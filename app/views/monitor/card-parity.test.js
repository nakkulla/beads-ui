/** @vitest-environment node */
/* global process */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest';
import { builtinEnvironments } from 'vitest/environments';
import { removeTempDir } from '../../../test/remove-temp-dir.js';

vi.mock('../../../server/bd.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return { ...actual, runBdJsonProjected: vi.fn() };
});

// 외부 대기 판정은 attach된 Worker의 waitJudge 캐시가 들고 있고 이 테스트는 Worker를
// attach하지 않는다. 그래서 `workerWaitState`만 바꿔, 고정 레코드를 서버의 진짜
// 판정(`judgeWaitReasons`)에 넣은 결과를 돌려준다 — 카드 재료는 여전히 서버가 만든다.
vi.mock('../../../server/worker/attach.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    readBeadTimeline: vi.fn(actual.readBeadTimeline),
    workerRepoId: vi.fn(actual.workerRepoId),
    workerRepoOperationCoordinator: vi.fn(
      actual.workerRepoOperationCoordinator
    ),
    workerWaitState: vi.fn(actual.workerWaitState),
    workerAttached: vi.fn(actual.workerAttached)
  };
});

// 서버 모듈은 모듈 수준에서 `new URL(..., import.meta.url)`을 쓰므로, jsdom 환경의
// 웹 변환으로는 읽히지 않는다. 이 파일은 node 환경에서 돌고 DOM은 vitest의 jsdom
// 환경 설치기로 전역에 올린다 — 뷰 모듈은 `document`가 있어야 import되므로 모든
// 모듈은 그 뒤에 동적으로 읽는다. `URL`은 Node 것을 되돌려 서버 모듈이 읽히게 한다.
const node_url = globalThis.URL;
const node_url_search_params = globalThis.URLSearchParams;
const jsdom_environment = await builtinEnvironments.jsdom.setup(globalThis, {
  jsdom: { url: 'http://localhost:3000/' }
});
globalThis.URL = node_url;
globalThis.URLSearchParams = node_url_search_params;

const {
  normalizeBdIssue,
  normalizeBdIssueList,
  normalizeBdReadyExplain,
  normalizeBdVersionCapability
} = await import('../../../server/bd-json.js');
const { runBdJsonProjected } = await import('../../../server/bd.js');
const { fetchListForSubscription } =
  await import('../../../server/list-adapters.js');
const { makeAttempt } = await import('../../../server/worker/queue-store.js');
const { hubAttemptDirectory, writeHubRecord } =
  await import('../../../server/worker/hub-attempt.js');
const {
  workerAttached,
  workerWaitState,
  readBeadTimeline,
  workerRepoId,
  workerRepoOperationCoordinator
} = await import('../../../server/worker/attach.js');
const { judgeWaitReasons } =
  await import('../../../server/worker/wait-judgment.js');
const { getWorkerRuntime, __resetWorkerRuntimeForTest: resetWorkerRuntime } =
  await import('../../../server/worker/runtime.js');
const {
  __resetWorkspaceSnapshotRuntimeForTest: resetWorkspaceSnapshotRuntime
} = await import('../../../server/workspace-snapshot-runtime.js');
const { buildMonitorPipeline, buildMonitorWorkspacesState } =
  await import('../../../server/ws/monitor-handlers.js');
const {
  decorateQueue,
  __setWorkerAccountCatalogForTest,
  __refreshWorkerAccountCatalogForTest,
  __resetWorkerQueueForTest
} = await import('../../../server/ws/worker-handlers.js');
const { SESSION_FINISH_SENT } =
  await import('../../../server/ws/worker-handlers.session-finish.js');
const { createMonitorPipelineStore } =
  await import('../../data/monitor-pipeline-store.js');
const { createSubscriptionIssueStore } =
  await import('../../data/subscription-issue-store.js');
const { createWorkerQueueStore } =
  await import('../../data/worker-queue-store.js');
const { closedRangeSince } = await import('../../data/closed-range.js');
const { createWorkerView } = await import('../worker/index.js');
const { createMonitorView } = await import('./index.js');

afterAll(() => {
  jsdom_environment.teardown(globalThis);
});

/** 2026-10-02 14:00 local — 고정 시계. */
const NOW = new Date(2026, 9, 2, 14, 0, 0).getTime();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** @type {string} */
let WS = '';
/** @type {string} */
let tmp_root = '';
/** @type {Array<() => void>} */
let teardown = [];

const workerTransport = vi.fn(async (/** @type {string} */ type) =>
  type === 'get-session-defaults' ? { values: {}, warnings: [] } : null
);
const monitorTransport = vi.fn(async () => null);

/**
 * @param {number} epoch_ms
 * @returns {string}
 */
function iso(epoch_ms) {
  return new Date(epoch_ms).toISOString();
}

/**
 * One raw `bd list --all` row.
 *
 * @param {string} id
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
function row(id, patch = {}) {
  return {
    id,
    title: `${id} 제목`,
    description: `${id} 설명`,
    status: 'open',
    priority: 2,
    issue_type: 'task',
    labels: [],
    metadata: { route: 'quick_fix' },
    dependencies: [],
    created_at: iso(NOW - 3 * DAY),
    updated_at: iso(NOW - 2 * HOUR),
    ...patch
  };
}

/**
 * The enclosed foreign landing pins of a Bead whose PR lives in another
 * repository (UI-k467).
 *
 * @param {number} number
 * @returns {Record<string, string>}
 */
function foreignPins(number) {
  return {
    route: 'quick_fix',
    foreign_repo: 'git@github.com:acme/research-repo-template.git',
    foreign_path: '/targets/research-repo-template',
    foreign_base: 'main',
    pr_url: `https://github.com/acme/research-repo-template/pull/${number}`
  };
}

/**
 * Rows one describe block lays over the shared repository, reset per test.
 *
 * @type {Array<Record<string, any>>}
 */
let extra_rows = [];

/**
 * The raw repository: every `bd list --all` row. 한 고정 자료가 여러 사례를
 * 함께 덮는다 — 사례 이름은 각 줄 위에 적는다.
 *
 * @returns {Array<Record<string, any>>}
 */
function rawIssues() {
  return [...baseIssues(), ...extra_rows];
}

/**
 * The shared rows every parity case draws.
 *
 * @returns {Array<Record<string, any>>}
 */
function baseIssues() {
  return [
    // 우선순위·타입·discovered-from이 있는 후보.
    row('C-1', {
      priority: 1,
      issue_type: 'bug',
      labels: ['frontend'],
      dependencies: [
        { issue_id: 'C-1', depends_on_id: 'C-0', type: 'discovered-from' }
      ]
    }),
    row('C-0', {
      status: 'closed',
      closed_at: iso(NOW - 3 * DAY),
      updated_at: iso(NOW - 3 * DAY)
    }),
    // 같은 plan의 두 후보 — plan 묶음.
    row('C-2', {
      metadata: {
        route: 'quick_fix',
        plan_path: 'docs/plans/2026-10-01-example-plan.md',
        plan_task_anchor: 'Phase 1'
      }
    }),
    row('C-3', {
      metadata: {
        route: 'quick_fix',
        plan_path: 'docs/plans/2026-10-01-example-plan.md',
        plan_task_anchor: 'Phase 2'
      }
    }),
    // 대기 큐의 복잡 + 영역 라벨.
    row('Q-1', {
      priority: 0,
      labels: ['complex', 'backend'],
      metadata: {
        route: 'quick_fix',
        complex_reason: 'hard_diagnosis+invariant_reasoning'
      }
    }),
    // 실행중의 복잡 + 영역 라벨.
    row('R-1', {
      status: 'in_progress',
      priority: 1,
      issue_type: 'feature',
      labels: ['complex', 'frontend'],
      metadata: {
        route: 'quick_fix',
        complex_reason: 'verification_by_judgment'
      }
    }),
    // 충돌 해소 중인 실행.
    row('S-1', { status: 'in_progress', issue_type: 'bug' }),
    // 파킹·orphaned 실패·base_moved 대기.
    row('K-1', { status: 'in_progress' }),
    row('O-1', { status: 'in_progress' }),
    row('B-1', { status: 'in_progress' }),
    // PR 대기 — 리뷰 세션이 도는 줄·정리 실패·충돌.
    row('W-1', { status: 'resolved' }),
    row('W-2', { status: 'resolved' }),
    row('W-3', { status: 'resolved' }),
    // PR 대기 — 핀이 있는 외부 PR 대상(UI-k467): 머지 가능 행과 사람 처리 행.
    row('W-4', { status: 'resolved', metadata: foreignPins(41) }),
    row('W-5', { status: 'resolved', metadata: foreignPins(42) }),
    // PR 대기 — 세션이 등록한 핀 있는 외부 PR 행(Worker attempt 없음).
    row('W-6', { status: 'resolved', metadata: foreignPins(43) }),
    // PR 대기 — 보관된 행(UI-0d9i: `⏸ 보류로 전환`)과, 보관된 채 보류된 행.
    row('W-7', {
      status: 'resolved',
      metadata: {
        route: 'quick_fix',
        pr_url: 'https://github.com/example/repo/pull/17'
      }
    }),
    row('W-8', {
      status: 'deferred',
      metadata: {
        route: 'quick_fix',
        pr_url: 'https://github.com/example/repo/pull/18'
      }
    }),
    // Worker 완료 행과, Worker 밖에서 닫힌 이슈.
    row('D-1', { status: 'closed', closed_at: iso(NOW - HOUR) }),
    row('X-1', {
      status: 'closed',
      closed_at: iso(NOW - 2 * HOUR),
      priority: 3
    }),
    // 보류.
    row('F-1', { status: 'deferred' }),
    // 자동 점검 Bead — Worker 점검 선반에만 선다 (UI-n1uo).
    row('H-1', { metadata: { hygiene_kind: 'instruction_budget' } }),
    // 대기 중인 Slurm 잡 하나를 기다리는 외부 대기 — 용량 줄·▶ 바로 실행.
    row('E-1')
  ];
}

/**
 * `bd show <id> --json`의 모양: 같은 행에서 `dependencies`만 `bd show`의 간선
 * 모양(`id`·`dependency_type`)으로 바뀐다.
 *
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
function showRow(raw) {
  return {
    ...raw,
    dependencies: raw.dependencies.map((/** @type {any} */ dep) => ({
      id: dep.depends_on_id,
      dependency_type: dep.type,
      status: 'open',
      title: dep.depends_on_id
    }))
  };
}

/**
 * Ready는 열린 후보이고, 나머지 열린 이슈는 막힘이 아니라 이미 레인에 있다.
 * `bd ready --explain`은 열린 행 전부를 ready로 본다.
 *
 * @param {Array<Record<string, any>>} issues
 * @returns {{ ready: Array<{ id: string }>, blocked: any[] }}
 */
function readyExplain(issues) {
  return {
    ready: issues
      .filter((issue) => issue.status === 'open')
      .map((issue) => ({ id: issue.id })),
    blocked: []
  };
}

/**
 * @param {{ ok: boolean, data?: unknown }} result - A `bd-json` projector result.
 * @returns {{ ok: true, protocol: { format: 'bare', schema_version: null }, data: unknown }}
 */
function projected(result) {
  if (!result.ok) {
    throw new Error('fixture is not a valid bd payload');
  }
  return {
    ok: true,
    protocol: { format: 'bare', schema_version: null },
    data: result.data
  };
}

/**
 * Answer every `bd` call the server layers make from the one raw repository.
 */
function stubBd() {
  const issues = rawIssues();
  vi.mocked(runBdJsonProjected).mockImplementation(
    /** @type {any} */ (
      async (/** @type {string} */ _family, /** @type {string[]} */ args) => {
        if (args[0] === 'version') {
          return projected(
            normalizeBdVersionCapability({
              version: '1.2.0-fork.1',
              commit: '6da490c1b54ed410150422380bb91fcf6f910bfa'
            })
          );
        }
        if (args[0] === 'list') {
          return projected(normalizeBdIssueList(issues));
        }
        if (args[0] === 'ready') {
          return projected(normalizeBdReadyExplain(readyExplain(issues)));
        }
        if (args[0] === 'show') {
          const found = issues.find((issue) => issue.id === args[1]);
          if (!found) {
            return {
              ok: false,
              error: { code: 'bd_exit_error', message: 'not found' }
            };
          }
          return projected(
            normalizeBdIssue(showRow(found), { expected_id: args[1] })
          );
        }
        return {
          ok: false,
          error: { code: 'bd_exit_error', message: `unexpected: ${args[0]}` }
        };
      }
    )
  );
}

/**
 * The raw Worker queue record — attempts, lane placement and the merge queue,
 * exactly what `queue.json` holds.
 *
 * @returns {Record<string, any>}
 */
function rawQueue() {
  return {
    revision: 7,
    auto_advance: false,
    auto_merge: false,
    slots: 3,
    serial_lane_count: 1,
    queue: [
      { bead_id: 'Q-1', added_at: NOW - 5 * HOUR },
      { bead_id: 'E-1', added_at: NOW - 4 * HOUR }
    ],
    serial_lanes: [],
    pr_wait: [
      { bead_id: 'W-1', added_at: NOW - 4 * HOUR },
      { bead_id: 'W-2', added_at: NOW - 3 * HOUR },
      { bead_id: 'W-3', added_at: NOW - 2 * HOUR },
      { bead_id: 'W-4', added_at: NOW - 2 * HOUR + 1 },
      { bead_id: 'W-5', added_at: NOW - 2 * HOUR + 2 },
      { bead_id: 'W-7', added_at: NOW - 2 * HOUR + 3 },
      { bead_id: 'W-8', added_at: NOW - 2 * HOUR + 4 }
    ],
    merge_shelved: {
      'W-7': { at: NOW - HOUR },
      'W-8': { at: NOW - HOUR }
    },
    done: [{ bead_id: 'D-1', added_at: NOW - HOUR }],
    merge_queue: [],
    cleanup_failed: {
      'W-2': { step: 'branch_cleanup', reason: 'boom', at: NOW - HOUR }
    },
    attempts: {
      'att-r1': makeAttempt({
        attempt_id: 'att-r1',
        bead_id: 'R-1',
        status: 'running',
        started_at: NOW - HOUR,
        session_id: 'sid-r1'
      }),
      'att-s1': {
        ...makeAttempt({
          attempt_id: 'att-s1',
          bead_id: 'S-1',
          status: 'running',
          started_at: NOW - 30 * 60 * 1000,
          session_id: 'sid-s1'
        }),
        conflict_resolution: true
      },
      'att-k1': makeAttempt({
        attempt_id: 'att-k1',
        bead_id: 'K-1',
        status: 'parked',
        started_at: NOW - 3 * HOUR,
        finished_at: NOW - 2 * HOUR,
        cause: 'session_parked',
        cause_detail: {
          summary: 'REVISE 판정 확인을 사용자에게 요청함',
          awaiting_user: 'spec_review',
          bead_status: 'in_progress'
        }
      }),
      'att-o1': makeAttempt({
        attempt_id: 'att-o1',
        bead_id: 'O-1',
        status: 'orphaned',
        started_at: NOW - 3 * HOUR,
        session_id: 'sid-o1'
      }),
      'att-b1': makeAttempt({
        attempt_id: 'att-b1',
        bead_id: 'B-1',
        status: 'waiting',
        started_at: NOW - 3 * HOUR,
        finished_at: NOW - 2 * HOUR,
        cause: 'base_moved',
        retry: {
          cause: 'base_moved',
          attempts: 1,
          max: 3,
          next_at: NOW + HOUR,
          origin_attempt_id: null
        }
      }),
      'att-w1-review': {
        ...makeAttempt({
          attempt_id: 'att-w1-review',
          bead_id: 'W-1',
          status: 'running',
          started_at: NOW - HOUR
        }),
        kind: 'review_session',
        origin: 'auto'
      }
    }
  };
}

/**
 * The public projection of E-1's external-wait record: one pending Slurm job
 * with capacity material (UI-qbgj §3.1).
 *
 * @returns {Record<string, any>}
 */
function externalWaitRecord() {
  return {
    wait_id: 'w-0123456789ab',
    root_dir: WS,
    bead_id: 'E-1',
    owner_kind: 'worker',
    stage: 'detached',
    budget: { turns_total: 3, turns_used: 0 },
    registered_at: iso(NOW - 4 * HOUR),
    next_observation_at: iso(NOW + 2 * 60 * 1000),
    error_count: 0,
    last_error: null,
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '249043',
        submitted_at: iso(NOW - 4 * HOUR),
        log_path: '/logs/249043.log',
        state: 'PENDING',
        observed_at: iso(NOW - 60 * 1000),
        capacity: {
          reason: 'Resources',
          est_start: iso(NOW + 2 * DAY),
          partition: 'debug',
          ahead: { jobs: 39, cpus: 624 },
          slurm: {
            cpu_alloc: 112,
            cpu_total: 112,
            mem_alloc_mb: 900 * 1024,
            mem_total_mb: 1000 * 1024
          },
          host: {
            name: 'wallace',
            cpus: 112,
            load1: 61,
            mem_available_mb: 902 * 1024
          },
          observed_at: iso(NOW - 60 * 1000)
        },
        terminal: null
      }
    ],
    completion: null,
    resume: null
  };
}

/**
 * Answer `workerWaitState` with E-1's record and the server's own judgment of
 * it against the raw queue.
 *
 * @param {Record<string, any>} raw_queue
 * @param {import('../../protocol.js').CapacityView['takeover_blocker']} [takeover_blocker]
 * @param {string[]} [judged_beads] - Beads whose own wait reasons the
 * server's judgment also carries, for a case that reads them.
 */
function seedExternalWait(raw_queue, takeover_blocker, judged_beads = []) {
  vi.mocked(workerWaitState).mockImplementation((root) => {
    const external_waits = root === WS ? [externalWaitRecord()] : [];
    const feedback = raw_queue.external_wait_feedback?.['w-0123456789ab'];
    if (feedback && external_waits.length > 0) {
      external_waits[0].stage = 'completing';
      external_waits[0].owner_kind = 'session';
      external_waits[0].feedback = feedback;
      external_waits[0].jobs[0].state = 'COMPLETED';
    }
    if (takeover_blocker && external_waits.length > 0) {
      external_waits[0].jobs[0].capacity.takeover_blocker = takeover_blocker;
    }
    const judged = judgeWaitReasons(
      /** @type {any} */ ({
        root_dir: root,
        queue: raw_queue,
        external_waits,
        blocker_facts: feedback
          ? { 'E-1': { external_wait: 'w-0123456789ab' } }
          : {},
        now: NOW
      })
    );
    return /** @type {any} */ ({
      external_waits,
      // 세션 소유 사람 필요 행(UI-gske §3.3)의 사유도 서버 판정 그대로 싣는다 —
      // 행이 없는 고정 자료에서는 아무것도 더하지 않는다.
      wait_reasons: judged.wait_reasons.filter(
        (/** @type {any} */ reason) =>
          reason.kind === 'external_job' ||
          String(reason.subject.bead_id).startsWith('session-inquiry:') ||
          judged_beads.includes(String(reason.subject.bead_id))
      )
    });
  });
}

/**
 * Seed what the PR poller observed for the PR 대기 beads.
 *
 * @param {string} [base_sha]
 */
function seedPrObservations(base_sha) {
  const observations = getWorkerRuntime().prObservations;
  /**
   * @param {number} number
   * @param {Record<string, string>} [patch]
   * @returns {any}
   */
  const pr = (number, patch = {}) => ({
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    merge_state_status: 'CLEAN',
    head_ref: `bead/${number}`,
    head_sha: String(number).repeat(40).slice(0, 40),
    base_ref: 'main',
    ...patch
  });
  observations.record(WS, 'W-1', {
    pr: pr(11),
    verification_base_sha: base_sha
  });
  observations.record(WS, 'W-2', {
    pr: pr(12, { state: 'MERGED', merge_sha: 'c'.repeat(40) })
  });
  observations.record(WS, 'W-3', {
    pr: pr(13, { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })
  });
  const foreign = {
    slug: 'acme/research-repo-template',
    repo_name: 'research-repo-template',
    base: 'main',
    path: '/targets/research-repo-template',
    handoff: null,
    base_sha: 'f'.repeat(40),
    verify_declared: false
  };
  observations.record(WS, 'W-4', {
    pr: pr(41, {
      url: 'https://github.com/acme/research-repo-template/pull/41'
    }),
    review_receipt: {
      state: 'current',
      head_sha: String(41).repeat(40).slice(0, 40)
    },
    foreign
  });
  observations.record(WS, 'W-5', {
    error: 'foreign_handoff:foreign_pr_base_mismatch',
    pr: pr(42, {
      url: 'https://github.com/acme/research-repo-template/pull/42',
      base_ref: 'develop'
    }),
    foreign: { ...foreign, handoff: 'foreign_pr_base_mismatch' }
  });
  // The scan's statuses (UI-0d9i §3.4): W-8 reads `deferred`, so the PR 대기
  // projection hides its row on both tabs.
  getWorkerRuntime().externalPrs.replaceStatuses(
    WS,
    Object.fromEntries(rawIssues().map((issue) => [issue.id, issue.status]))
  );
  const w6_url = 'https://github.com/acme/research-repo-template/pull/43';
  getWorkerRuntime().externalPrs.replace(
    WS,
    [
      {
        bead_id: 'W-6',
        pr_url: w6_url,
        pr_number: 43,
        foreign_pins: foreignPins(43)
      }
    ],
    { origin_slug: 'example/repo' }
  );
  observations.record(WS, 'W-6', {
    pr: pr(43, { url: w6_url }),
    review_receipt: {
      state: 'current',
      head_sha: String(43).repeat(40).slice(0, 40)
    },
    foreign
  });
}

/**
 * Let the two async caches fill from the faked `bd`: the candidate scan and the
 * per-bead `bd show` reads. Both are the production fills, just awaited.
 *
 * @returns {Promise<void>}
 */
async function warmServerCaches() {
  const runtime = getWorkerRuntime();
  runtime.runnableCache.setSubscriberCount(() => 1);
  const ids = rawIssues().map((issue) => issue.id);
  runtime.runnableCache.runnableFor(WS, [], { include_unadmitted: true });
  await vi.waitFor(() => {
    expect(
      runtime.runnableCache.runnablePeek(WS, [], { include_unadmitted: true })
        .length
    ).toBeGreaterThan(0);
  });
  runtime.titleCache.titlesFor(WS, ids);
  await vi.waitFor(() => {
    expect(Object.keys(runtime.titleCache.titlesFor(WS, ids))).toHaveLength(
      ids.length
    );
  });
}

/**
 * @param {unknown} value
 * @returns {any}
 */
function overTheWire(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * The one issue store the Worker tab reads for a subscription id.
 *
 * @returns {{ getStore: (id: string) => any, snapshotFor: (id: string) => any[], subscribe: (fn: (id: string) => void) => () => void }}
 */
function createIssueStores() {
  /** @type {Map<string, any>} */
  const stores = new Map();
  /** @type {Set<(client_id: string) => void>} */
  const listeners = new Set();
  /** @param {string} id */
  function getStore(id) {
    let store = stores.get(id);
    if (!store) {
      store = createSubscriptionIssueStore(id);
      stores.set(id, store);
      store.subscribe(() => {
        for (const fn of Array.from(listeners)) {
          fn(id);
        }
      });
    }
    return store;
  }
  return {
    getStore,
    snapshotFor: (id) => getStore(id).snapshot().slice(),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
}

/**
 * Worker 탭: 서버의 목록 투영(여섯 구독)과 `decorateQueue` 스냅샷을 스토어에
 * 싣고 진짜 뷰를 그린다.
 *
 * @param {HTMLElement} mount
 * @param {Record<string, any>} queue_snapshot
 * @param {any} [execPresetStore]
 */
async function mountWorker(mount, queue_snapshot, execPresetStore) {
  const stores = createIssueStores();
  const subscriptions = [
    ['tab:worker:ready', { type: 'ready-issues' }],
    ['tab:worker:blocked', { type: 'blocked-issues' }],
    ['tab:worker:in-progress', { type: 'in-progress-issues' }],
    ['tab:worker:resolved', { type: 'resolved-issues' }],
    [
      'tab:worker:closed',
      {
        type: 'closed-issues',
        params: { since: closedRangeSince('today', NOW) ?? 0 }
      }
    ],
    ['tab:worker:deferred', { type: 'deferred-issues' }]
  ];
  for (const [key, spec] of subscriptions) {
    const result = await fetchListForSubscription(/** @type {any} */ (spec), {
      cwd: WS,
      workspace_snapshot: true
    });
    if (!result.ok) {
      throw new Error(`list ${key} failed: ${result.error.message}`);
    }
    stores.getStore(/** @type {string} */ (key)).applyPush({
      type: 'snapshot',
      id: key,
      revision: 1,
      issues: overTheWire(result.items)
    });
  }
  const queueStore = createWorkerQueueStore();
  queueStore.set(overTheWire(queue_snapshot));
  const view = createWorkerView(mount, {
    issueStores: stores,
    queueStore,
    transport: workerTransport,
    getWorkspacePath: () => WS,
    ...(execPresetStore ? { execPresetStore } : {})
  });
  teardown.push(() => view.destroy());
  view.load();
  return queueStore;
}

/**
 * Draw the Monitor tab from the two aggregation projections of the server
 * (`buildMonitorPipeline`, `buildMonitorWorkspacesState`) through the real
 * pipeline store and the real view, with no hand-built input.
 *
 * @param {HTMLElement} mount
 * @param {Record<string, any>} raw_queue
 * @param {any} [execPresetStore]
 */
function mountMonitor(mount, raw_queue, execPresetStore) {
  const seams = {
    listWorkspaces: () => [{ path: WS }],
    listHidden: () => [],
    snapshotFor: (/** @type {string} */ key) => decorateQueue(key, raw_queue)
  };
  const workspaces = buildMonitorPipeline(seams);
  const workspaces_state = buildMonitorWorkspacesState({
    ...seams,
    issuePrefixFor: () => 'P',
    sessionDefaultsFor: () => ({ values: {}, warnings: [], state: 'ready' }),
    workspaceAccountsFor: () => null
  });
  const pipelineStore = createMonitorPipelineStore();
  pipelineStore.set(overTheWire(workspaces), overTheWire(workspaces_state));
  const view = createMonitorView(mount, {
    gotoIssue: () => {},
    transport: monitorTransport,
    router: { gotoView: () => {} },
    pipelineStore,
    getWorkspacePath: () => WS,
    switchWorkspace: () => Promise.resolve(null),
    now: () => NOW,
    ...(execPresetStore ? { execPresetStore } : {})
  });
  teardown.push(() => view.clear());
  view.load();
  return pipelineStore;
}

/**
 * Both tabs, drawn from the one raw state.
 *
 * @param {import('../../protocol.js').CapacityView['takeover_blocker']} [takeover_blocker]
 * @param {Record<string, any>} [queue_patch] - Top-level fields laid over the
 * raw queue record.
 * @param {any} [execPresetStore] - The preset snapshot both tabs read their
 * chip bindings from.
 * @param {string[]} [judged_beads] - Beads whose own wait reasons the server
 * judgment carries to both tabs.
 * @param {string} [base_sha] - Current verified target for W-1.
 */
async function drawBothTabs(
  takeover_blocker,
  queue_patch = {},
  execPresetStore,
  judged_beads = [],
  base_sha
) {
  stubBd();
  seedPrObservations(base_sha);
  await warmServerCaches();
  const raw_queue = { ...rawQueue(), ...queue_patch };
  seedExternalWait(raw_queue, takeover_blocker, judged_beads);
  const queue_snapshot = decorateQueue(WS, raw_queue);
  const worker = document.createElement('div');
  const monitor = document.createElement('div');
  document.body.append(worker, monitor);
  const queueStore = await mountWorker(worker, queue_snapshot, execPresetStore);
  const pipelineStore = mountMonitor(monitor, raw_queue, execPresetStore);
  return { worker, monitor, queueStore, pipelineStore };
}

/**
 * @param {HTMLElement} mount
 * @returns {Map<string, HTMLElement>}
 */
function cardsByBead(mount) {
  /** @type {Map<string, HTMLElement>} */
  const cards = new Map();
  for (const card of Array.from(
    mount.querySelectorAll(
      '.worker-card[data-bead-id], .worker-mini[data-bead-id], .rtile[data-bead-id]'
    )
  )) {
    cards.set(
      /** @type {string} */ (card.getAttribute('data-bead-id')),
      /** @type {HTMLElement} */ (card)
    );
  }
  return cards;
}

test.each(['claude', 'codex', 'agy'])(
  'projects the same unconfirmed %s hub continuation in both tabs',
  async (runner) => {
    const source = 'source@example.com';
    const alternate = 'alternate@example.com';
    __setWorkerAccountCatalogForTest({
      listClaude: async () => ({
        ok: true,
        accounts: [source, alternate].map((email) => ({
          email,
          status: 'ok',
          windows: [{ key: '5h', pct: 20 }]
        }))
      })
    });
    teardown.push(__resetWorkerQueueForTest);
    await __refreshWorkerAccountCatalogForTest();
    const raw = rawQueue();
    const attempt_id = 'att-r1';
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...raw.attempts,
        [attempt_id]: {
          ...raw.attempts[attempt_id],
          runner,
          transport: 'hub',
          hub_phase: 'live',
          exec: 'worker',
          claude_account: source,
          result_unconfirmed_since: NOW - 1000,
          interactive: { pane_id: 'w1:p7' }
        }
      }
    });

    const buttons = [worker, monitor].map((mount) =>
      cardsByBead(mount)
        .get('R-1')
        ?.querySelector('button.rtile__handoff')
        ?.getAttribute('data-attempt-id')
    );

    expect(buttons).toEqual(
      runner === 'claude' ? [attempt_id, attempt_id] : [undefined, undefined]
    );
  }
);

beforeEach(() => {
  workerTransport.mockClear();
  monitorTransport.mockClear();
  tmp_root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-card-parity-'));
  WS = path.join(tmp_root, 'repo-a');
  fs.mkdirSync(WS, { recursive: true });
  extra_rows = [];
  process.env.XDG_STATE_HOME = path.join(tmp_root, 'state');
  process.env.BDUI_CONFIG_PATH = path.join(tmp_root, 'absent', 'config.toml');
  window.localStorage.clear();
  for (const key of [
    'beads-ui.worker.lane-collapsed',
    'beads-ui.monitor.lane-collapsed'
  ]) {
    window.localStorage.setItem(
      key,
      JSON.stringify({ lanes: { done: false }, areas: {} })
    );
  }
  resetWorkerRuntime();
  resetWorkspaceSnapshotRuntime();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  document.body.innerHTML = '';
});

afterEach(() => {
  while (teardown.length > 0) {
    teardown.pop()?.();
  }
  vi.useRealTimers();
  resetWorkerRuntime();
  resetWorkspaceSnapshotRuntime();
  delete process.env.XDG_STATE_HOME;
  delete process.env.BDUI_CONFIG_PATH;
  removeTempDir(tmp_root);
});

/**
 * The comparison material of one card: every chip, badge, button and link in
 * it as `tag.sorted-classes text`, sorted.
 * Only what spec section 9 names as an intended difference is left out:
 *
 * - repository coordinates: the repo badge (`*__repo`).
 * - done row shape: the Monitor done row is the three-line variant, which
 *   carries no priority badge (`doneThreeLineRow`), so `.worker-pri` is left
 *   out of rows in the done lane only.
 *
 * One more is left out though section 9 does not list it yet: the waiting
 * row's `↑`/`↓` nudge buttons (`worker-mini__rowops-up`·`-down`). The Monitor
 * draws them as the touch stand-in for drag, and the Worker tab deliberately
 * has none (`2026-09-02-worker-operation-surface-unify-design.md`: "Worker 탭에
 * `↑↓` nudge를 추가하지 않는다").
 *
 * Nothing else is normalized: both tabs run on the same frozen clock, so the
 * relative-time text compares as drawn.
 *
 * @param {HTMLElement} card
 * @returns {string[]}
 */
function partsOf(card) {
  const in_done_lane = card.closest('[id$="-done"]') !== null;
  /** @type {string[]} */
  const parts = [];
  for (const el of Array.from(
    card.querySelectorAll(
      'button, a, [class*="chip"], [class*="badge"], .worker-pri'
    )
  )) {
    const classes = Array.from(el.classList);
    if (classes.some((name) => name.endsWith('__repo'))) {
      continue;
    }
    if (in_done_lane && el.classList.contains('worker-pri')) {
      continue;
    }
    if (
      el.classList.contains('worker-mini__rowops-up') ||
      el.classList.contains('worker-mini__rowops-down')
    ) {
      continue;
    }
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    parts.push(
      `${el.tagName.toLowerCase()}.${classes.sort().join('.')} ${text}`
    );
  }
  return parts.sort();
}

/**
 * @param {Map<string, HTMLElement>} cards
 * @param {string[]} ids
 * @returns {Record<string, string[]>}
 */
function partsByBead(cards, ids) {
  return Object.fromEntries(
    ids.map((id) => [id, partsOf(/** @type {HTMLElement} */ (cards.get(id)))])
  );
}

/**
 * 두 탭의 공통 레인과 보류 선반에 서는 Bead ID. Worker 전용 행은 §9가 정한다.
 */
const SHARED_BEADS = [
  'B-1',
  'C-1',
  'C-2',
  'C-3',
  'D-1',
  'E-1',
  'F-1',
  'K-1',
  'O-1',
  'Q-1',
  'R-1',
  'S-1',
  'W-1',
  'W-2',
  'W-3',
  'W-4',
  'W-5',
  'W-6',
  'W-7',
  'W-8',
  'X-1'
];

describe('card parity between the Worker and Monitor tabs (UI-f2sy §10)', () => {
  test.each(['ended-attempt', 'older-attempt'])(
    'binds early PR log completion to the displayed attempt (%s)',
    async (id) => {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      const merge_sha = 'b'.repeat(40);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        Response.json({
          ok: true,
          status: 'ended',
          attempt: { id, started_at: NOW - HOUR, offset: 0 }
        })
      );

      const { worker, monitor } = await drawBothTabs(undefined, {
        pr_wait: rawQueue().pr_wait.map(
          (/** @type {Record<string,any>} */ row) =>
            row.bead_id === 'W-1'
              ? { ...row, merge_sha, cleanup_cursor: 'repo_operations' }
              : row
        ),
        repo_operations: {
          ['deploy-ended-' + id]: {
            schema: 1,
            kind: 'deploy',
            state: 'running',
            attempt_id: 'ended-attempt',
            target_sha: merge_sha,
            subjects: [{ bead_id: 'W-1', merged_sha: merge_sha }],
            started_at: NOW - HOUR,
            log_path: path.join(tmp_root, 'ended.log')
          }
        }
      });

      for (const view of [worker, monitor]) {
        const card = cardsByBead(view).get('W-1');
        if (id === 'older-attempt') {
          await vi.waitFor(() =>
            expect(card?.textContent).toContain('조회 지연')
          );
          expect(
            card?.querySelector('.merge-live__indeterminate')
          ).not.toBeNull();
          continue;
        }
        await vi.waitFor(() =>
          expect(card?.querySelector('[role=progressbar]')).toBeNull()
        );
        expect(
          card?.querySelector('.worker-mini__badge')?.textContent
        ).toContain('배포 결과 확인 필요');
        expect(card?.textContent).toContain('배포 실행은 끝났지만');
        expect(card?.querySelector('.act-dot,.merge-live__stage')).toBeNull();
      }
    }
  );

  test('shows identical live progress and opens the same operation log on both tabs', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const merge_sha = 'a'.repeat(40);
    const started_at = NOW - 180_000;
    const log_path = path.join(tmp_root, 'deploy.log');
    const fetch_log = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const query = new URL(String(input), 'http://localhost').searchParams;
        if (query.get('view') === 'summary') {
          return Response.json({
            ok: true,
            status: 'running',
            attempt: { id: 'attempt-1', started_at, offset: 0 },
            line: 'vite building for production',
            output_at: NOW - 5000,
            step: { name: '번들 생성', index: 2, total: 5 },
            typical_ms: 240_000
          });
        }
        return Response.json({
          ok: true,
          path: log_path,
          running: false,
          attempts: [],
          preamble: []
        });
      });

    const { worker, monitor } = await drawBothTabs(undefined, {
      pr_wait: rawQueue().pr_wait.map(
        (/** @type {Record<string, any>} */ row) =>
          row.bead_id === 'W-1'
            ? { ...row, merge_sha, cleanup_cursor: 'repo_operations' }
            : row
      ),
      repo_operations: {
        'deploy-live': {
          schema: 1,
          kind: 'deploy',
          state: 'running',
          target_sha: merge_sha,
          subjects: [{ bead_id: 'W-1', merged_sha: merge_sha }],
          started_at,
          log_path
        }
      }
    });
    await vi.waitFor(() =>
      expect(worker.querySelector('.merge-live__line')?.textContent).toBe(
        'vite building for production'
      )
    );
    const cards = [worker, monitor].map((mount) =>
      cardsByBead(mount).get('W-1')
    );
    const controls = cards.map(
      (card) =>
        /** @type {HTMLButtonElement} */ (
          card?.querySelector('.merge-live__open')
        )
    );
    controls.forEach((control) => control.click());

    expect(cards[1]?.querySelector('.merge-live')?.textContent).toBe(
      cards[0]?.querySelector('.merge-live')?.textContent
    );
    for (const card of cards) {
      expect(card?.querySelectorAll('[role=progressbar]')).toHaveLength(1);
      expect(
        card?.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')
      ).toBe('40');
    }
    expect(
      fetch_log.mock.calls
        .map(([input]) => new URL(String(input), 'http://localhost'))
        .filter((url) => url.pathname === '/api/repo-ops-log')
        .map((url) => url.searchParams.get('id'))
    ).toEqual(['deploy-live', 'deploy-live', 'deploy-live']);
  });

  test('shows the same live base-change recheck on an unmerged PR in both tabs', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const head_sha = '1'.repeat(40);
    const base_sha = '3'.repeat(40);
    const log_path = path.join(tmp_root, 'verify.log');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        ok: true,
        status: 'running',
        attempt: { id: 'attempt-1', started_at: NOW - 60_000, offset: 0 },
        line: 'vitest run',
        output_at: NOW - 2000,
        step: { name: '테스트', index: 5, total: 5 },
        typical_ms: 180_000
      })
    );
    vi.mocked(workerRepoId).mockReturnValue(WS);
    teardown.push(() => vi.mocked(workerRepoId).mockReset());

    const { worker, monitor } = await drawBothTabs(
      undefined,
      {
        repo_operations: {
          'verify-live': {
            schema: 1,
            kind: 'verify',
            state: 'running',
            repo_id: WS,
            target_base: 'main',
            effective_base_sha: base_sha,
            target_sha: head_sha,
            verify_head_sha: head_sha,
            pr_verifications: {
              'W-1': {
                pr_number: 11,
                pr_url: 'https://github.com/example/repo/pull/11',
                head_sha,
                at: NOW - 60_000,
                reason: 'base_changed',
                base_changed: true
              }
            },
            subjects: [{ bead_id: 'W-1', merged_sha: head_sha }],
            started_at: NOW - 60_000,
            log_path
          }
        }
      },
      undefined,
      [],
      base_sha
    );
    await vi.waitFor(() =>
      expect(worker.querySelector('.merge-live__line')?.textContent).toBe(
        'vitest run'
      )
    );
    const cards = [worker, monitor].map((mount) =>
      cardsByBead(mount).get('W-1')
    );

    expect(
      cards.map((card) =>
        card?.querySelector('.merge-live .merge-step')?.textContent?.trim()
      )
    ).toEqual(['main 변경으로 재검증 중', 'main 변경으로 재검증 중']);
  });

  /**
   * @param {string} code
   * @param {boolean} opted_out
   */
  function drawStoppedDeploy(code, opted_out) {
    const merge_sha = 'c'.repeat(40);
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(375);
    teardown.push(() => width.mockRestore());
    vi.mocked(workerRepoId).mockReturnValue(WS);
    teardown.push(() => vi.mocked(workerRepoId).mockReset());
    return drawBothTabs(undefined, {
      pr_wait: [
        {
          bead_id: 'W-2',
          added_at: NOW - HOUR,
          merge_sha,
          cleanup_cursor: 'repo_operations'
        }
      ],
      repo_ops_opt_out: { deploy: opted_out },
      cleanup_failed: {
        'W-2': {
          step: 'repo_operations',
          reason: code,
          deploy_operation_id: 'deploy-1',
          at: NOW
        }
      },
      repo_operations: {
        'deploy-1': {
          schema: 1,
          kind: 'deploy',
          state: 'failed',
          repo_id: WS,
          target_base: 'main',
          target_sha: 'd'.repeat(40),
          attempt_id: 'run-1',
          subjects: [{ bead_id: 'W-2', merged_sha: merge_sha }],
          finished_at: NOW,
          failure: { code }
        }
      }
    });
  }

  test.each(['condition_wait', 'script_failed'])(
    'retries only the displayed %s deployment from both mobile cards',
    async (code) => {
      const { worker, monitor } = await drawStoppedDeploy(code, false);

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('W-2');
        const button = /** @type {HTMLButtonElement} */ (
          card?.querySelector('.worker-mini__merge')
        );
        expect(
          card?.querySelector('.worker-mini__resolve')?.textContent
        ).toContain('세션에서 이어가기');
        expect(button.textContent?.trim()).toBe('배포 재시도');
        if (code === 'condition_wait') {
          expect(card?.textContent).toContain('배포 조건 대기');
        }
        button.click();
        button.click();
        expect(button.disabled).toBe(true);
        expect(card?.textContent).toContain('배포 재시도 요청 중');
      }

      for (const send of [workerTransport, monitorTransport]) {
        expect(send).toHaveBeenCalledWith('worker-cleanup-retry', {
          bead_id: 'W-2',
          expected_revision: 7,
          ...(send === monitorTransport ? { root_dir: WS } : {}),
          deploy_retry: {
            step: 'repo_operations',
            operation_id: 'deploy-1',
            target_base: 'main',
            merge_sha: 'c'.repeat(40),
            target_sha: 'd'.repeat(40)
          }
        });
      }
    }
  );

  test.each([
    [
      { outcome: 'refused', reason: 'target_moved' },
      '대상 브랜치의 커밋이 바뀌었습니다'
    ],
    [{ outcome: 'condition_wait', reason: 'condition_wait' }, '아직 대기 중'],
    [
      { outcome: 'pending', retried: true, pending: true },
      '배포 재시도 진행 중'
    ],
    [{ outcome: 'succeeded', retried: true }, '배포와 정리를 마쳤습니다'],
    [
      {
        outcome: 'failed',
        cleanup_step: 'branch_cleanup',
        reason: 'branch_cleanup_failed'
      },
      '배포 성공 · 정리 실패'
    ]
  ])(
    'reports the deployment response %j on both cards',
    async (response, text) => {
      const { worker, monitor } = await drawStoppedDeploy(
        'condition_wait',
        false
      );
      workerTransport.mockResolvedValueOnce(/** @type {any} */ (response));
      monitorTransport.mockResolvedValueOnce(/** @type {any} */ (response));

      for (const view of [worker, monitor]) {
        cardsByBead(view)
          .get('W-2')
          ?.querySelector('button.worker-mini__merge')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }
      await vi.waitFor(() => {
        const messages = Array.from(
          document.querySelectorAll('.toast'),
          (toast) => toast.textContent
        );
        expect(
          messages.filter((message) => message?.includes(text))
        ).toHaveLength(2);
      });
    }
  );

  test('explains a disabled retry on both opted-out mobile cards', async () => {
    const { worker, monitor } = await drawStoppedDeploy('condition_wait', true);

    for (const mount of [worker, monitor]) {
      const card = cardsByBead(mount).get('W-2');
      expect(
        card?.querySelector('.worker-mini__merge:disabled')?.textContent
      ).toContain('배포 재시도');
      expect(card?.textContent).toContain('배포 제외');
    }
  });

  test.each(
    ['pre_merge', 'post_merge', 'deploy'].flatMap((stage) =>
      [true, false].map((off) => ({ stage, off }))
    )
  )(
    'scopes a $stage skip to the displayed PR in both tabs (opt out $off)',
    async ({ stage, off }) => {
      const pre = stage === 'pre_merge';
      const deploy = stage === 'deploy';
      const id = pre ? 'W-1' : 'W-2';
      const number = pre ? 11 : 12;
      const head_sha = String(number).repeat(20);
      const base_sha = 'd'.repeat(40);
      const merge_sha = 'c'.repeat(40);
      const pr_url = 'https://github.com/example/repo/pull/' + number;
      const log_path = tmp_root + '/failed.log';
      const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(false);
      vi.mocked(workerRepoId).mockReturnValue(WS);
      teardown.push(() => {
        confirm.mockRestore();
        vi.mocked(workerRepoId).mockReset();
      });
      const { worker, monitor } = await drawBothTabs(
        undefined,
        {
          attempts: {},
          pr_wait: [
            {
              bead_id: id,
              added_at: NOW,
              pr_url,
              ...(pre
                ? {}
                : {
                    merge_sha,
                    cleanup_cursor: 'repo_operations',
                    cleanup_target_sha: base_sha,
                    cleanup_head_sha: head_sha
                  })
            }
          ],
          repo_ops_opt_out: { [deploy ? 'deploy' : 'verify']: off },
          cleanup_failed: pre
            ? {}
            : {
                [id]: {
                  step: 'repo_operations',
                  reason: 'script_failed',
                  log_path,
                  ...(deploy ? { deploy_operation_id: 'failed' } : {}),
                  at: NOW
                }
              },
          repo_operations: {
            failed: {
              schema: 1,
              kind: deploy ? 'deploy' : 'verify',
              state: 'failed',
              repo_id: WS,
              target_base: 'main',
              target_sha: pre ? head_sha : deploy ? base_sha : merge_sha,
              effective_base_sha: base_sha,
              verify_stage: stage,
              verify_head_shas: [head_sha],
              pr_verifications: pre
                ? { [id]: { pr_number: number, pr_url, head_sha, at: NOW } }
                : {},
              subjects: [
                { bead_id: id, merged_sha: pre ? head_sha : merge_sha }
              ],
              log_path,
              finished_at: NOW,
              failure: { code: 'script_failed', detail: 'script error' }
            }
          }
        },
        undefined,
        [],
        base_sha
      );

      for (const [view, send] of [
        [worker, workerTransport],
        [monitor, monitorTransport]
      ]) {
        const card = cardsByBead(/** @type {HTMLElement} */ (view)).get(id);
        const skip = /** @type {HTMLButtonElement} */ (
          card?.querySelector('.worker-mini__skip')
        );
        expect(skip?.textContent?.trim()).toBe(
          pre ? '검증 없이 머지' : deploy ? '배포 없이 정리' : '검증 없이 정리'
        );
        expect(card?.classList.contains('worker-mini--done')).toBe(false);
        expect(!!card?.querySelector('.worker-mini__merge:enabled')).toBe(!off);
        confirm.mockClear();
        if (!off) {
          confirm.mockReturnValue(false);
          skip.click();
          expect(confirm).toHaveBeenCalledWith(
            expect.stringContaining('#' + number)
          );
          expect(send).not.toHaveBeenCalledWith(
            expect.stringMatching(/^worker-(cleanup|merge)/),
            expect.anything()
          );
          confirm.mockReturnValue(true);
        }
        skip.click();
        expect(confirm).toHaveBeenCalledTimes(off ? 0 : 2);
        expect(send).toHaveBeenCalledWith(
          pre ? 'worker-merge-queue-add' : 'worker-cleanup-retry',
          {
            bead_id: id,
            expected_revision: 7,
            ...(view === monitor ? { root_dir: WS } : {}),
            skip_failure: {
              stage,
              operation_id: 'failed',
              bead_id: id,
              head_sha,
              pr_url,
              target_base: 'main',
              base_sha,
              target_sha: pre ? head_sha : base_sha,
              merge_sha: pre ? null : merge_sha
            }
          }
        );
      }
    }
  );

  test('shows the same stopped cleanup and its recorded cause in both tabs', async () => {
    const merge_sha = 'a'.repeat(40);
    const { worker, monitor } = await drawBothTabs(undefined, {
      pr_wait: rawQueue().pr_wait.map(
        (/** @type {Record<string, any>} */ row) =>
          row.bead_id === 'W-2'
            ? { ...row, merge_sha, cleanup_cursor: 'repo_operations' }
            : row
      ),
      cleanup_failed: {
        'W-2': {
          step: 'repo_operations',
          reason: 'script_failed',
          deploy_operation_id: 'deploy-1',
          at: NOW
        }
      },
      repo_operations: {
        'deploy-1': {
          schema: 1,
          kind: 'deploy',
          state: 'failed',
          target_sha: merge_sha,
          subjects: [{ bead_id: 'W-2', merged_sha: merge_sha }],
          failure: { code: 'script_failed', detail: '서비스 재시작 시간 초과' }
        }
      }
    });

    for (const mount of [worker, monitor]) {
      const card = cardsByBead(mount).get('W-2');
      expect(card?.textContent).toContain('정리 멈춤 · 2/5 저장소 작업');
      expect(card?.textContent).toContain(
        '배포 실패 · 서비스 재시작 시간 초과'
      );
      expect(card?.textContent).not.toContain('4/6');
      expect(card?.querySelector('.worker-step')).toBeNull();
    }
  });

  test.each([
    ['runner_stopping', '폐기 중 · 실행 종료 기다리는 중'],
    ['window_closing', '폐기 중 · 세션 창 닫는 중']
  ])(
    'shows the %s discard stage on both running cards',
    async (stage, label) => {
      const { worker, monitor } = await drawBothTabs(undefined, {
        discard_operations: {
          'discard-1': {
            bead_id: 'R-1',
            attempt_id: 'att-r1',
            phase: 'backup_verified',
            receipts: {
              hub_close_wait: {
                stage,
                started_at: NOW,
                deadline_at: NOW + 60_000
              }
            }
          }
        }
      });

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('R-1');
        const receipt = card?.querySelector(
          '.worker-discard-receipt[role="status"]'
        );
        expect(receipt?.textContent).toContain(label);
        expect(
          card?.querySelector('.rtile__discard')?.hasAttribute('disabled')
        ).toBe(true);
      }
    }
  );

  test.each([
    [
      'runner_stopping',
      'hub_close_timeout_runner',
      '폐기 실패 · 1분 안에 실행 종료를 확인하지 못했습니다'
    ],
    [
      'window_closing',
      'hub_close_timeout_window',
      '폐기 실패 · 1분 안에 세션 창 닫힘을 확인하지 못했습니다'
    ]
  ])(
    'offers the same retry for %s timeouts on both running cards',
    async (stage, last_error, label) => {
      const { worker, monitor } = await drawBothTabs(undefined, {
        discard_operations: {
          'discard-1': {
            bead_id: 'R-1',
            attempt_id: 'att-r1',
            phase: 'backup_verified',
            last_error,
            receipts: {
              hub_close_wait: {
                stage,
                started_at: NOW - 60_000,
                deadline_at: NOW
              }
            }
          }
        }
      });

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('R-1');
        const receipt = card?.querySelector(
          '.worker-discard-receipt[role="alert"]'
        );
        const retry = card?.querySelector('.rtile__discard');
        expect(receipt?.textContent).toContain(label);
        expect(retry?.textContent?.trim()).toBe('워커로 이어가기');
        expect(retry?.getAttribute('data-operation-id')).toBe('discard-1');
        expect(retry?.hasAttribute('disabled')).toBe(false);
        expect(retry?.getAttribute('title')).toBe(
          `${label} — 카드에서 같은 폐기를 다시 시도할 수 있습니다`
        );
      }
    }
  );

  test.each([
    ['background_wait_since', '백그라운드 작업 대기 중'],
    ['result_unconfirmed_since', '결과 미확인']
  ])('shows %s on both running cards', async (key, label) => {
    const { attempts } = rawQueue();
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...attempts,
        'att-r1': {
          ...attempts['att-r1'],
          transport: 'hub',
          [key]: NOW - HOUR
        }
      }
    });

    for (const mount of [worker, monitor]) {
      expect(
        mount.querySelector('.rtile[data-bead-id="R-1"] .rtile__activity-text')
          ?.textContent
      ).toBe(label);
    }
  });

  test('renders the same gauges, verified wait and read-only filters in both tabs', async () => {
    const resources = {
      at_ms: NOW,
      cores: 16,
      bytes: 64 * 2 ** 30,
      idle_pct: 25,
      memory_used: 32 * 2 ** 30,
      memory_pressure: 'normal',
      mode: 'observe',
      target: 10,
      granted: 2,
      issues: { cpu: 4.6, rss: 6.3 * 2 ** 30 },
      shared: { cpu: 1.4, rss: null },
      rows: {
        'R-1': {
          cpu: 4.6,
          rss: 6.3 * 2 ** 30,
          history: [{ at_ms: NOW, cpu: 4.6 }]
        },
        'W-1': {
          cpu: null,
          rss: null,
          history: [],
          verification: {
            kind: 'test',
            state: 'waiting',
            requested: 6,
            granted: 0,
            reason: 'capacity',
            since_ms: NOW - 42000,
            next_check_ms: NOW + 8000
          }
        }
      }
    };

    const { worker, monitor } = await drawBothTabs(undefined, { resources });

    for (const mount of [worker, monitor]) {
      const summary = mount.querySelector('.resource-summary');
      expect(
        summary
          ?.querySelector('[aria-label="전체 CPU"]')
          ?.getAttribute('aria-valuenow')
      ).toBe('75');
      expect(
        summary
          ?.querySelector('[aria-label="전체 메모리"]')
          ?.getAttribute('aria-valuenow')
      ).toBe('50');
      expect(summary?.textContent).toContain('메모리 압박 정상');
      expect(
        Array.from(
          summary?.querySelectorAll('.resource-cpu-track i') || [],
          (part) => parseFloat(/** @type {HTMLElement} */ (part).style.width)
        )
      ).toEqual([expect.closeTo(28.75), 8.75, 37.5, 25]);
      const running = cardsByBead(mount).get('R-1');
      const waiting = cardsByBead(mount).get('W-1');
      expect(running?.textContent).toContain('29%');
      expect(running?.textContent).toContain('6.3GB');
      expect(running?.querySelectorAll('[role="meter"]')).toHaveLength(2);
      expect(waiting?.textContent).toContain('검증 자리 대기 42초');
      expect(waiting?.querySelector('[role="meter"]')).toBeNull();
      const button = running?.querySelector('button.resource-detail');
      if (!(button instanceof HTMLButtonElement)) {
        throw new Error('missing detail');
      }
      button.click();
      expect(running?.querySelector('svg[role="img"]')).toBeTruthy();
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
      expect(document.activeElement).toBe(button);
      const filter = mount.querySelector('[data-resource-filter="waiting"]');
      if (!(filter instanceof HTMLButtonElement)) {
        throw new Error('missing filter');
      }
      filter.click();
      expect(filter.getAttribute('aria-pressed')).toBe('true');
      expect(cardsByBead(mount).get('R-1')?.hidden).toBe(true);
      expect(cardsByBead(mount).get('W-1')?.hidden).toBe(false);
    }
  });

  test('renders the same agy usage badge in both running cards', async () => {
    const raw_queue = rawQueue();
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...raw_queue.attempts,
        'att-r1': {
          ...raw_queue.attempts['att-r1'],
          runner: 'agy',
          model: 'gemini-4-neon-high',
          usage: {
            input_tokens: 42,
            output_tokens: 3,
            cache_read_input_tokens: 100
          }
        }
      }
    });

    const badges = [worker, monitor].map((mount) =>
      mount.querySelector('.rtile[data-bead-id="R-1"] .worker-usage')
    );
    for (const badge of badges) {
      expect(badge?.textContent?.trim()).toBe('agy τ 45 · 단가 없음');
    }
    expect(badges[1]?.outerHTML).toBe(badges[0]?.outerHTML);
  });

  test('renders a verify repair with the same running tile and quiet PR row as a conflict session', async () => {
    const raw_queue = rawQueue();
    const pr_wait = [
      ...raw_queue.pr_wait,
      { bead_id: 'S-1', added_at: NOW - HOUR }
    ];
    const conflict = await drawBothTabs(undefined, { pr_wait });

    const repair = await drawBothTabs(undefined, {
      pr_wait,
      attempts: {
        ...raw_queue.attempts,
        'att-s1': { ...raw_queue.attempts['att-s1'], verify_repair: true }
      }
    });

    for (const selector of [
      '.rtile[data-bead-id="S-1"]',
      '.worker-mini:not(.worker-mini--ghost)[data-bead-id="S-1"]'
    ]) {
      const cards = [
        conflict.worker,
        conflict.monitor,
        repair.worker,
        repair.monitor
      ].map((mount) =>
        Array.from(mount.querySelectorAll(/** @type {string} */ (selector)))
      );
      for (const matches of cards) {
        expect(matches).toHaveLength(1);
        expect(partsOf(/** @type {HTMLElement} */ (matches[0]))).toEqual(
          partsOf(/** @type {HTMLElement} */ (cards[0][0]))
        );
      }
    }
  });

  test('draws the same hold badge and continuation controls for a session PR on both tabs', async () => {
    const raw_queue = rawQueue();
    const bead_id = 'W-3';
    const sha = 'a'.repeat(40);
    const { worker, monitor } = await drawBothTabs(undefined, {
      pr_wait: raw_queue.pr_wait.map(
        (/** @type {{ bead_id: string }} */ entry) =>
          entry.bead_id === bead_id ? { ...entry, external: true } : entry
      ),
      completion_intents: {
        [bead_id]: {
          session_pr: true,
          target_base: 'main',
          phase: 'holding',
          active_op: null,
          subject: { role: 'root', bead_id, head_sha: sha, merged_sha: null },
          hold: {
            class: 'pre_merge_hold',
            cause: 'verify_failure',
            reason: 'script_failed',
            head_sha: sha
          },
          terminal_reason: null,
          auto_resolution: null
        }
      }
    });

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get(bead_id)
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get(bead_id)
    );
    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    expect(worker_card.textContent).toContain('세션에서 이어가기');
  });

  test('shows the spec authoring action on a non-blocking follow-up candidate in both tabs', async () => {
    const source = 'P-source';
    const followup = 'P-followup';
    extra_rows = [
      row(source),
      row(followup, {
        metadata: { route: 'spec_backed' },
        dependencies: [
          { issue_id: followup, depends_on_id: source, type: 'discovered-from' }
        ]
      })
    ];

    const { worker, monitor } = await drawBothTabs();

    for (const mount of [worker, monitor]) {
      const cards = cardsByBead(mount);
      const button = cards
        .get(followup)
        ?.querySelector('.worker-card__foot .worker-spec-authoring');
      expect(button?.textContent?.trim()).toBe('스펙 작성 세션');
      expect(button?.getAttribute('data-bead-id')).toBe(followup);
      expect(
        cards.get(source)?.querySelector('.worker-spec-authoring')
      ).toBeNull();
    }
  });

  test.each([
    ['missing', '후속 미배치 · 배치 요청 미확인'],
    ['pending', '후속 배치 확인 중'],
    ['changed', '후속 미배치 · 자리 재확인 필요'],
    ['held', '후속 배치 보류'],
    ['cancelled', '후속 배치 취소됨']
  ])(
    'renders the %s follow-up reason in the same candidate slot on both tabs',
    async (state, reason) => {
      const source_id = 'P-source';
      const id = 'P-child';
      extra_rows = [
        row(source_id),
        row(id, {
          dependencies: [
            { issue_id: id, depends_on_id: source_id, type: 'discovered-from' }
          ]
        })
      ];
      const patch = {
        attempts: {
          parent: makeAttempt({
            attempt_id: 'parent',
            bead_id: source_id,
            status: 'stopped'
          })
        },
        followup_requests:
          state === 'missing' ? {} : { [id]: { source_id, state } }
      };

      const { worker, monitor } = await drawBothTabs(undefined, patch);

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get(id);
        expect(card?.textContent).toContain(reason);
        expect(
          Boolean(
            card?.querySelector(
              '.worker-card__foot [data-action="queue-remove"]'
            )
          )
        ).toBe(state === 'pending');
      }
    }
  );

  test('reads a shared source history once per projection even when it is empty', async () => {
    const source_id = 'P-source';
    extra_rows = [
      row(source_id),
      ...['P-first', 'P-second'].map((id) =>
        row(id, {
          dependencies: [
            { issue_id: id, depends_on_id: source_id, type: 'discovered-from' }
          ]
        })
      )
    ];
    stubBd();
    await warmServerCaches();
    const read = vi.spyOn(getWorkerRuntime().queueStore, 'readAttemptsForBead');

    decorateQueue(WS, rawQueue());

    expect(read.mock.calls.filter(([, id]) => id === source_id)).toHaveLength(
      1
    );
  });

  test.each(['admission', 'waiting'])(
    'renders spec_needed from %s on the blocker and original identically in both tabs',
    async (evidence) => {
      const blocker = 'P-spec';
      const original = 'P-original';
      extra_rows = [
        row(blocker, { metadata: { route: 'spec_backed' } }),
        row(original, {
          dependencies: [
            { issue_id: original, depends_on_id: blocker, type: 'blocks' }
          ]
        })
      ];

      const { worker, monitor } = await drawBothTabs(undefined, {
        queue: [{ bead_id: original, added_at: NOW }],
        ...(evidence === 'admission'
          ? {
              admission: {
                [original]: {
                  reason: 'prerequisite_unmet',
                  blockers: [{ id: blocker, rig: null, status: 'open' }]
                }
              }
            }
          : {
              attempts: {
                ...rawQueue().attempts,
                'att-original': makeAttempt({
                  attempt_id: 'att-original',
                  bead_id: original,
                  status: 'waiting',
                  started_at: NOW - HOUR,
                  finished_at: NOW - HOUR / 2,
                  cause: 'prerequisite_unmet',
                  cause_detail: {
                    blockers: [{ id: blocker, rig: null, status: 'open' }]
                  }
                })
              }
            })
      });

      for (const id of [blocker, original]) {
        const cards = [worker, monitor].map(
          (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get(id))
        );
        expect(cards[0]).toBeDefined();
        expect(cards[1]).toBeDefined();
        expect(partsOf(cards[0])).toEqual(partsOf(cards[1]));
        for (const card of cards) {
          expect(
            card
              .querySelector(
                '.worker-card__foot .worker-spec-authoring, .worker-mini__foot .worker-spec-authoring, .rtile__foot .worker-spec-authoring'
              )
              ?.textContent?.trim()
          ).toBe('스펙 작성 세션');
          expect(
            card
              .querySelector('.worker-spec-authoring')
              ?.getAttribute('data-bead-id')
          ).toBe(blocker);
          if (id === blocker) {
            expect(
              card.querySelector('[class$="__head"]')?.textContent
            ).toContain('✍️ 스펙 확정 필요');
          } else {
            expect(
              card.querySelector('.worker-dep--pred')?.textContent
            ).toContain(`⛓ ${blocker} ✍️`);
          }
        }
      }
    }
  );

  test.each(['queued', 'in_progress', 'published'])(
    'removes spec authoring displays when B becomes %s in both tabs',
    async (state) => {
      const blocker = 'P-spec';
      const original = 'P-original';
      extra_rows = [
        row(blocker, {
          status: state === 'in_progress' ? state : 'open',
          metadata: {
            route: 'spec_backed',
            ...(state === 'published'
              ? { spec_review: `self@${'a'.repeat(40)}` }
              : {})
          },
          ...(state === 'published' ? { spec_id: 'docs/spec.md' } : {})
        }),
        row(original, {
          dependencies: [
            { issue_id: original, depends_on_id: blocker, type: 'blocks' }
          ]
        })
      ];

      const { worker, monitor } = await drawBothTabs(undefined, {
        queue: [
          { bead_id: original, added_at: NOW },
          ...(state === 'queued' ? [{ bead_id: blocker, added_at: NOW }] : [])
        ],
        admission: {
          [original]: {
            reason: 'prerequisite_unmet',
            blockers: [{ id: blocker, rig: null, status: 'open' }]
          }
        }
      });

      for (const mount of [worker, monitor]) {
        expect(mount.querySelector('.worker-spec-authoring')).toBeNull();
        expect(mount.textContent).not.toContain('✍️');
      }
    }
  );

  test('shows matching spec progress and one Discord link on the original and prerequisite cards', async () => {
    const blocker = 'P-spec';
    const original = 'P-original';
    const url = 'https://discord.com/channels/101/202';
    vi.spyOn(
      getWorkerRuntime().interactiveLauncher,
      'readBridgeThreads'
    ).mockReturnValue(
      /** @type {any} */ (new Map([['draft-session', { url }]]))
    );
    extra_rows = [
      row(blocker, { metadata: { route: 'spec_backed' } }),
      row(original)
    ];

    const { worker, monitor } = await drawBothTabs(undefined, {
      queue: [{ bead_id: original, added_at: NOW }],
      admission: {
        [original]: {
          reason: 'prerequisite_unmet',
          blockers: [{ id: blocker, rig: null, status: 'open' }]
        }
      },
      interactive_sessions: {
        [`${blocker}:spec_authoring`]: {
          bead_id: blocker,
          kind: 'spec_authoring',
          provider: 'claude',
          state: 'live',
          settled_at: null,
          session_id: 'draft-session',
          pane_id: '%1',
          tmux_session: 'inquiry',
          tmux_window: blocker,
          launched_at: NOW - 180_000,
          turn_state: 'running',
          turn_state_since: NOW - 120_000,
          last_message: { text: '범위를 확인했습니다.', at: NOW - 60_000 }
        }
      }
    });

    for (const id of [original, blocker]) {
      const rows = [worker, monitor].map((mount) => {
        const card = cardsByBead(mount).get(id);
        const progress = card?.querySelector('.worker-spec-authoring-progress');
        expect(card?.querySelector('.worker-spec-authoring')).toBeNull();
        expect(
          card?.querySelectorAll('.interactive-session-discord')
        ).toHaveLength(1);
        expect(progress?.querySelector('a')?.getAttribute('href')).toBe(url);
        expect(progress?.textContent).toContain('작업 중 2분');
        expect(progress?.textContent).toContain('범위를 확인했습니다.');
        if (id === original) {
          expect(progress?.textContent).toContain(blocker);
        }
        return progress?.textContent;
      });
      expect(rows[0]).toBe(rows[1]);
    }
  });

  test.each([true, false])(
    'pairs each prerequisite with its own progress and thread when the bridge is %s',
    async (bridge_active) => {
      const original = 'P-original';
      const drafting = 'P-drafting';
      const startup = 'P-startup';
      const ids = [drafting, startup];
      const url = 'https://discord.com/channels/101/202';
      const launcher = getWorkerRuntime().interactiveLauncher;
      vi.spyOn(launcher, 'bridgeActive').mockReturnValue(bridge_active);
      vi.spyOn(launcher, 'readBridgeThreads').mockReturnValue(
        /** @type {any} */ (
          new Map([
            ['draft-session', { url }],
            ['inquiry-session', { url: 'https://discord.com/channels/101/303' }]
          ])
        )
      );
      extra_rows = [
        row(original),
        ...ids.map((id) => row(id, { metadata: { route: 'spec_backed' } }))
      ];
      const window = {
        kind: 'spec_authoring',
        provider: 'codex',
        state: 'live',
        settled_at: null,
        pane_id: '%1',
        tmux_session: 'inquiry',
        launched_at: NOW - 180_000
      };

      const { worker, monitor } = await drawBothTabs(undefined, {
        queue: [{ bead_id: original, added_at: NOW }],
        admission: {
          [original]: {
            reason: 'prerequisite_unmet',
            blockers: ids.map((id) => ({ id, rig: null, status: 'open' }))
          }
        },
        interactive_sessions: {
          [`${drafting}:spec_authoring`]: {
            ...window,
            bead_id: drafting,
            tmux_window: drafting,
            session_id: 'draft-session',
            turn_state: 'question',
            last_message: { text: '범위를 골라 주세요.', at: NOW - 50_000 }
          },
          [`${startup}:inquiry`]: {
            ...window,
            bead_id: startup,
            tmux_window: 'other',
            kind: 'inquiry',
            session_id: 'inquiry-session'
          },
          [`${startup}:spec_authoring`]: {
            ...window,
            bead_id: startup,
            tmux_window: startup,
            startup_wait: {
              kind: 'trust',
              fingerprint: 'trust-screen',
              since: NOW - 60_000
            }
          }
        }
      });

      const progress = [worker, monitor].map((mount) =>
        Array.from(
          cardsByBead(mount)
            .get(original)
            ?.querySelectorAll('.worker-spec-authoring-progress') || [],
          (line) => ({
            text: line.textContent?.replace(/\s+/g, ' ').trim(),
            url: line.querySelector('a')?.getAttribute('href') ?? null,
            pending:
              line.querySelector('button[disabled]')?.textContent?.trim() ??
              null
          })
        )
      );
      expect(progress[0]).toEqual([
        {
          text: `▤ ${drafting} 스펙 작성 · 확인 필요 · 범위를 골라 주세요. ↗ Discord`,
          url,
          pending: null
        },
        {
          text: `▤ ${startup} 스펙 작성 · 시작 화면 대기 · 폴더 신뢰 1분${bridge_active ? ' Discord 준비 중' : ''}`,
          url: null,
          pending: bridge_active ? 'Discord 준비 중' : null
        }
      ]);
      expect(progress[1]).toEqual(progress[0]);
    }
  );

  test('projects parallel running occupants before waiting rows without changing drop coordinates', async () => {
    const raw = rawQueue();
    raw.attempts['att-r1'].serial_lane_id = null;
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: raw.attempts
    });

    const cards = [worker, monitor].map((mount) => {
      const ghost = /** @type {HTMLElement} */ (
        mount.querySelector('.worker-mini--ghost[data-bead-id="R-1"]')
      );
      const lane = /** @type {HTMLElement} */ (
        ghost?.closest('.worker-wait__area--parallel, .worker-wait__lane')
      );
      expect(ghost).not.toBeNull();
      expect(ghost.textContent).toContain('실행 중 · 점유');
      expect(ghost.classList.contains('worker-mini--held')).toBe(false);
      expect(ghost.getAttribute('draggable')).toBe('false');
      expect(
        ghost.querySelector('[data-queue-index], [data-resume]')
      ).toBeNull();
      expect(ghost.closest('[data-row-index]')).toBeNull();
      expect(
        lane
          .querySelector('.worker-pane__count, .worker-wait__area-count')
          ?.textContent?.trim()
      ).toBe('4');
      expect(
        Array.from(lane.querySelectorAll('[data-row-index]'), (el) =>
          el.getAttribute('data-row-index')
        )
      ).toEqual(['0', '1']);
      expect(
        lane.querySelector('[data-bead-id]')?.getAttribute('data-bead-id')
      ).toBe('R-1');
      expect(mount.querySelector('.rtile[data-bead-id="R-1"]')).not.toBeNull();
      return partsOf(ghost);
    });

    expect(cards[0]).toEqual(cards[1]);
  });

  test('offers the same discard on a withdrawn candidate in both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...rawQueue().attempts,
        withdrawn: makeAttempt({
          attempt_id: 'withdrawn',
          bead_id: 'C-1',
          status: 'paused',
          withdrawn: {
            at: NOW - HOUR,
            from_status: 'running',
            from_cause: null
          }
        })
      }
    });
    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('C-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('C-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    for (const card of [worker_card, monitor_card]) {
      expect(
        card
          .querySelector('.worker-card__foot .worker-mini__discard')
          ?.getAttribute('data-attempt-id')
      ).toBe('withdrawn');
    }
  });

  test('stands [세션에서 이어가기] in the foot of a paused tile on both tabs (UI-6kj0 §3.2)', async () => {
    extra_rows = [row('P-1', { status: 'in_progress' })];
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...rawQueue().attempts,
        'att-p1': makeAttempt({
          attempt_id: 'att-p1',
          bead_id: 'P-1',
          status: 'paused',
          started_at: NOW - HOUR,
          session_id: 'sid-p1'
        })
      }
    });
    const worker_tile = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('P-1')
    );
    const monitor_tile = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('P-1')
    );

    for (const tile of [worker_tile, monitor_tile]) {
      expect(
        tile.querySelector('.rtile__foot .op-btn.rtile__resolve')
      ).not.toBeNull();
    }
    expect(partsOf(monitor_tile)).toEqual(partsOf(worker_tile));
  });

  test('stands every lane bead of the fixture on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const worker_ids = [...cardsByBead(worker).keys()];
    const monitor_ids = [...cardsByBead(monitor).keys()];

    expect(monitor_ids.sort()).toEqual(SHARED_BEADS);
    expect(worker_ids.filter((id) => monitor_ids.includes(id)).sort()).toEqual(
      SHARED_BEADS
    );
  });

  test('draws the same chips, badges and buttons for every bead both tabs show', async () => {
    const { worker, monitor } = await drawBothTabs();

    const worker_cards = cardsByBead(worker);
    const monitor_cards = cardsByBead(monitor);

    expect(partsByBead(monitor_cards, SHARED_BEADS)).toEqual(
      partsByBead(worker_cards, SHARED_BEADS)
    );
  });

  test('draws the same bound chip on a quick_fix issue from the quick fix bindings', async () => {
    const preset_store = {
      get: () => ({
        revision: 4,
        presets: [
          {
            id: 'q1',
            name: '빠른 수정',
            applies_to: 'quick_fix',
            settings: { impl_runtime: 'claude' }
          }
        ],
        chip_bindings: { complex: null, frontend: null, backend: null },
        quick_fix_chip_bindings: {
          complex: 'q1',
          frontend: null,
          backend: null
        }
      }),
      set: () => {},
      subscribe: () => () => {}
    };
    const { worker, monitor } = await drawBothTabs(undefined, {}, preset_store);

    const worker_cards = cardsByBead(worker);
    const monitor_cards = cardsByBead(monitor);

    expect(
      monitor_cards.get('Q-1')?.querySelector('.judgement-chip--bound')
    ).toBeInstanceOf(HTMLElement);
    expect(
      worker_cards.get('Q-1')?.querySelector('.judgement-chip--bound')
    ).toBeInstanceOf(HTMLElement);
    expect(partsByBead(monitor_cards, SHARED_BEADS)).toEqual(
      partsByBead(worker_cards, SHARED_BEADS)
    );
  });

  test('labels the pinned foreign PR merge button with the target name on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const labels = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount).get('W-4')?.querySelector('.worker-mini__merge')
          ?.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
    );

    expect(labels).toEqual([
      '머지 ↗ research-repo-template',
      '머지 ↗ research-repo-template'
    ]);
  });

  test('names the stopped-cleanup button 정리 재시도 on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const labels = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount).get('W-2')?.querySelector('.worker-mini__merge')
          ?.textContent || ''
      ).trim()
    );

    expect(labels).toEqual(['정리 재시도', '정리 재시도']);
  });

  test('draws [폐기] on the pinned session-registered external row on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const labels = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount).get('W-6')?.querySelector('.worker-mini__discard')
          ?.textContent || ''
      ).trim()
    );

    expect(labels).toEqual(['폐기', '폐기']);
  });

  test('draws the foreign handoff badge on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const texts = [worker, monitor].map(
      (mount) => cardsByBead(mount).get('W-5')?.textContent || ''
    );

    for (const text of texts) {
      expect(text).toContain('외부 PR · 사람 조치 필요');
    }
  });

  test('draws the same persisted refusal and owner actions on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      external_wait_feedback: {
        'w-0123456789ab': {
          bead_id: 'E-1',
          kind: 'session_resume',
          reason: 'owner_alive',
          at: NOW,
          version: 7,
          session_ref: 'claude:s1@host',
          owner_tmux: 'dev:@1.%7'
        }
      }
    });

    const cards = [worker, monitor].map(
      (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get('E-1'))
    );

    expect(partsOf(cards[0])).toEqual(partsOf(cards[1]));
    for (const card of cards) {
      expect(card.textContent).toContain('외부 작업 완료');
      expect(
        card.querySelector('.external-wait__feedback')?.textContent
      ).toContain('원래 세션이 열려 있어 새로 열지 않았습니다');
      expect(card.querySelectorAll('[data-feedback-action]')).toHaveLength(2);
    }
  });

  test('draws the capacity lines and the run-now button on the external wait card', async () => {
    const { worker, monitor } = await drawBothTabs();

    for (const mount of [worker, monitor]) {
      const card = /** @type {HTMLElement} */ (cardsByBead(mount).get('E-1'));
      expect(card.querySelectorAll('.external-job__note')).toHaveLength(2);
      expect(
        card
          .querySelector('[data-external-wait-op="external_wait_takeover"]')
          ?.textContent?.trim()
      ).toBe('▶ 바로 실행');
    }
  });

  test.each(
    /** @type {const} */ ([
      'no_launch_record',
      'workflow_local_profile_missing'
    ])
  )(
    'replaces run-now with the same %s explanation on both tabs',
    async (takeover_blocker) => {
      const { worker, monitor } = await drawBothTabs(takeover_blocker);

      const worker_card = /** @type {HTMLElement} */ (
        cardsByBead(worker).get('E-1')
      );
      const monitor_card = /** @type {HTMLElement} */ (
        cardsByBead(monitor).get('E-1')
      );

      expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
      for (const card of [worker_card, monitor_card]) {
        const notes = card.querySelectorAll('.external-job__note');
        expect(notes).toHaveLength(3);
        expect(notes[2].textContent).toContain('바로 실행 불가 ·');
        expect(
          card.querySelector('[data-external-wait-op="external_wait_takeover"]')
        ).toBeNull();
      }
    }
  );

  test.each([true, false])(
    'draws the same automatic-resume hold on a failed tile (legacy stop %s)',
    async (legacy_stop) => {
      const attempts = Object.fromEntries(
        ['O-1', 'K-1'].map((bead_id) => [
          `failure-${bead_id}`,
          {
            ...makeAttempt({
              attempt_id: `failure-${bead_id}`,
              bead_id,
              status: 'failed',
              started_at: NOW - 2 * HOUR,
              finished_at: NOW - HOUR,
              transport: 'hub',
              cause:
                bead_id === 'O-1'
                  ? 'result_line_missing_after_correction'
                  : 'session_failed:no_result',
              session_id: `session-${bead_id}`
            }),
            ...(bead_id === 'O-1'
              ? { attempt_failure_resume_pending: true }
              : {})
          }
        ])
      );
      const dir = hubAttemptDirectory(WS, 'failure-K-1');
      fs.mkdirSync(dir, { recursive: true });
      if (legacy_stop) {
        writeHubRecord(dir, 'stop.json', {
          attempt_id: 'failure-K-1',
          reason: 'no_result'
        });
      }
      vi.mocked(readBeadTimeline).mockImplementation((_ws, bead_id) =>
        bead_id === 'O-1'
          ? [
              'auto_retry',
              'auto_retry',
              'auto_retry',
              'auto_recovery',
              'manual_resume'
            ].map((detail, index) => ({
              kind: 'dispatched',
              bead_id,
              attempt_id: `child-${index}`,
              event_id: `dispatch-${index}`,
              detail,
              summary: 'Worker 창',
              at: NOW - HOUR * (7 - index)
            }))
          : []
      );
      const { worker, monitor } = await drawBothTabs(undefined, { attempts });
      vi.mocked(readBeadTimeline).mockReset();

      const worker_cards = cardsByBead(worker);
      const monitor_cards = cardsByBead(monitor);
      const worker_tile = /** @type {HTMLElement} */ (worker_cards.get('O-1'));
      const monitor_tile = /** @type {HTMLElement} */ (
        monitor_cards.get('O-1')
      );
      expect(partsOf(monitor_tile)).toEqual(partsOf(worker_tile));
      for (const tile of [worker_tile, monitor_tile]) {
        expect(tile.textContent).toContain(
          '결과 줄을 한 번 요청했지만 응답에 없어 창을 닫았습니다'
        );
        expect(tile.textContent).toContain(
          '자동 재시도 3회 · 자동 복구 1회 · 수동 이어하기 1회'
        );
        expect(
          tile.querySelector('.rtile__hd-main .wait-verdict')?.textContent
        ).toContain('자동 재개 대기');
        expect(tile.textContent).toContain('이어하기');
        expect(tile.textContent).not.toContain('지금 재시도');
      }
      for (const cards of [worker_cards, monitor_cards]) {
        expect(cards.get('K-1')?.textContent).toContain('실패');
        expect(cards.get('K-1')?.textContent).not.toContain('자동 재개 대기');
        expect(
          cards
            .get('K-1')
            ?.textContent?.includes('결과 줄이 없어 허브가 창을 닫았습니다')
        ).toBe(legacy_stop);
      }
    }
  );

  test.each([
    [
      'background_wait_timeout',
      '백그라운드 대기 시간 초과로 45분 뒤 창을 닫았습니다.'
    ],
    [
      'result_correction_failed',
      '결과 줄을 요청할 수 없어 보정을 종료했습니다.'
    ],
    [
      'result_correction_unknown',
      '결과 줄 요청의 전달 여부를 확인할 수 없어 보정을 종료했습니다.'
    ],
    [
      'result_correction_timeout',
      '결과 줄 요청 뒤 120초 동안 작업 진전이 없어 창을 닫았습니다.'
    ],
    [
      'result_line_missing_after_correction',
      '결과 줄을 한 번 요청했지만 응답에 없어 창을 닫았습니다.'
    ]
  ])(
    'shows hub failure cause %s on both cards and in their failure details',
    async (cause, sentence) => {
      const attempt = makeAttempt({
        attempt_id: 'correction-O-1',
        bead_id: 'O-1',
        status: 'failed',
        transport: 'hub',
        started_at: NOW - 2 * HOUR,
        finished_at: NOW - HOUR,
        cause
      });
      const { worker, monitor } = await drawBothTabs(undefined, {
        attempts: { 'correction-O-1': attempt }
      });

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('O-1');
        expect(card?.querySelector('.rtile__cause')?.textContent?.trim()).toBe(
          sentence
        );
        card
          ?.querySelector('button.rtile__failure-badge')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const detail = cardsByBead(mount)
          .get('O-1')
          ?.querySelector('.rtile__failure-pop');
        expect(detail?.textContent).toContain(sentence);
        expect(
          detail?.querySelector('.rtile__failure-more code')?.textContent
        ).toBe(cause);
      }
    }
  );

  test('draws the same log-view control on a PR 대기 row whose completion failed', async () => {
    const log_path = path.join(tmp_root, 'state', 'deploy.log');
    const { worker, monitor } = await drawBothTabs(undefined, {
      completion_intents: {
        'W-1': {
          target_base: 'main',
          phase: 'needs_human',
          subject: { role: 'root', bead_id: 'W-1' },
          active_op: null,
          terminal_reason: { stage: 'deploy', reason: 'x', log_path },
          auto_resolution: null,
          paused_resolution: null
        }
      }
    });

    const controls = [worker, monitor].map((mount) => {
      const control = /** @type {HTMLElement|null} */ (
        cardsByBead(mount)
          .get('W-1')
          ?.querySelector('[data-seam="log-view-open"]') || null
      );
      return control
        ? {
            text: control.textContent?.trim(),
            data: { ...control.dataset }
          }
        : null;
    });

    expect(controls[0]).toEqual({
      text: '로그 보기',
      data: {
        seam: 'log-view-open',
        workspace: WS,
        logSource: 'completion',
        logId: 'W-1',
        logPath: log_path
      }
    });
    expect(controls[1]).toEqual(controls[0]);
    expect(
      partsOf(/** @type {HTMLElement} */ (cardsByBead(monitor).get('W-1')))
    ).toEqual(
      partsOf(/** @type {HTMLElement} */ (cardsByBead(worker).get('W-1')))
    );
  });

  // UI-3v1h §5.5: 이 저장소에 멤버가 없는 전역 target도 두 탭에 같은 칩을 세운다.
  test('draws the same provider gate from a hold another workspace observed', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      provider_hold: {
        claude: {
          since: NOW - HOUR,
          generation: 3,
          targets: [
            {
              target_id: 't-elsewhere',
              origin: '/elsewhere',
              kind: 'outage',
              model: 'opus',
              account: null,
              detail: 'overloaded_529',
              last_error: 'API Error: 529 Overloaded',
              resets_at: null,
              rearm_count: 0,
              attempt_ids: [],
              next_probe_at: NOW + HOUR
            }
          ]
        }
      }
    });

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('Q-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('Q-1')
    );
    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    expect(
      worker_card.querySelector('.worker-dep--gate-provider_outage')
    ).not.toBeNull();
  });

  test('projects a Codex attempt held on its Agy review in both tabs', async () => {
    const raw = rawQueue();
    const id = 'att-r1';
    const model = 'gemini-4-neon-high';
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...raw.attempts,
        [id]: {
          ...raw.attempts[id],
          status: 'paused',
          runner: 'codex',
          cause: 'provider_outage:usage_limit'
        }
      },
      provider_hold: {
        agy: {
          since: NOW - HOUR,
          generation: 3,
          targets: [
            {
              target_id: 'agy-review-target',
              kind: 'usage_limit',
              model,
              account: 'a'.repeat(64),
              detail: 'usage_limit',
              limit_kind: 'gemini-individual',
              attempt_ids: [id],
              next_probe_at: NOW + HOUR
            }
          ]
        }
      }
    });

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('R-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('R-1')
    );
    expect(worker_card.classList.contains('rtile--provider-hold')).toBe(true);
    expect(worker_card.textContent).toContain(model);
    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test.each([true, false])(
    'guides the same Claude login hold in both tabs with a matching account=%s',
    async (matching) => {
      const email = 'held@example.com';
      const raw = rawQueue();
      const attempt_id = 'att-r1';
      __setWorkerAccountCatalogForTest({
        listClaude: async () => ({
          ok: true,
          accounts: [
            {
              email: matching ? email : 'other@example.com',
              number: 4,
              status: 'ok'
            }
          ]
        })
      });
      teardown.push(__resetWorkerQueueForTest);
      await __refreshWorkerAccountCatalogForTest();
      const { worker, monitor } = await drawBothTabs(undefined, {
        attempts: {
          ...raw.attempts,
          [attempt_id]: {
            ...raw.attempts[attempt_id],
            status: 'paused',
            runner: 'claude',
            claude_account: email,
            cause: 'provider_outage:credential'
          }
        },
        provider_hold: {
          claude: {
            since: NOW - HOUR,
            generation: 3,
            targets: [
              {
                target_id: 'credential-target',
                kind: 'outage',
                model: 'opus',
                account: email,
                detail: 'credential',
                attempt_ids: [attempt_id],
                next_probe_at: NOW + HOUR
              }
            ]
          }
        }
      });

      for (const mount of [worker, monitor]) {
        const card = /** @type {HTMLElement} */ (cardsByBead(mount).get('R-1'));
        expect(
          card.querySelector('.rtile__held-summary')?.textContent?.trim()
        ).toBe(`${matching ? '계정 4' : email} 로그인 풀림 · 재로그인 필요`);
        const guide = vi.fn();
        mount.addEventListener('claude-relogin-guide', guide);
        const button = /** @type {HTMLButtonElement|null} */ (
          card.querySelector('.rtile__foot .rtile__relogin')
        );
        if (matching) {
          expect(button?.classList.contains('op-btn')).toBe(true);
          button?.click();
          expect(guide).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ detail: email })
          );
        } else {
          expect(button).toBeNull();
        }
      }
    }
  );

  test('shows an issue closed outside the Worker in both done lanes', async () => {
    const { worker, monitor } = await drawBothTabs();

    expect(
      worker.querySelector('#worker-pane-done [data-bead-id="X-1"]')
    ).not.toBeNull();
    expect(monitor.querySelectorAll('[data-bead-id="X-1"]')).toHaveLength(1);
  });

  test('places a deferred issue on both shelves', async () => {
    const { worker, monitor } = await drawBothTabs();

    const counts = [worker, monitor].map(
      (mount) =>
        mount.querySelectorAll(
          '.worker-deferred .worker-card[data-bead-id="F-1"]'
        ).length
    );

    expect(counts).toEqual([1, 1]);
  });

  test('stands an inspection issue only on the Worker inspection shelf (UI-n1uo)', async () => {
    const { worker, monitor } = await drawBothTabs();

    expect(
      worker.querySelector('.worker-hygiene [data-bead-id="H-1"]')
    ).not.toBeNull();
    expect(monitor.querySelector('[data-bead-id="H-1"]')).toBeNull();
  });

  test('draws ⏸ 보류로 전환 on the shelved row on both tabs (UI-0d9i §3.1)', async () => {
    const { worker, monitor } = await drawBothTabs();

    const holders = [worker, monitor].map((mount) =>
      Array.from(mount.querySelectorAll('.worker-mini__defer')).map((button) =>
        button.closest('[data-bead-id]')?.getAttribute('data-bead-id')
      )
    );

    expect(holders).toEqual([['W-7'], ['W-7']]);
  });

  test('moves a deferred PR row from PR 대기 to 보류 on both tabs (UI-0d9i §3.4)', async () => {
    const { worker, monitor } = await drawBothTabs();

    const locations = [worker, monitor].map((mount) => ({
      pr_wait: mount.querySelectorAll('.worker-mini[data-bead-id="W-8"]')
        .length,
      deferred: mount.querySelectorAll(
        '.worker-deferred .worker-card[data-bead-id="W-8"]'
      ).length
    }));

    expect(locations).toEqual([
      { pr_wait: 0, deferred: 1 },
      { pr_wait: 0, deferred: 1 }
    ]);
  });

  test('offers ↺ 되살리기 on each deferred shelf', async () => {
    const { worker, monitor } = await drawBothTabs();

    const counts = [worker, monitor].map(
      (mount) =>
        mount.querySelectorAll(
          '.worker-deferred [data-bead-id="F-1"] .worker-card__revive'
        ).length
    );

    expect(counts).toEqual([1, 1]);
  });

  /**
   * Y-1's residue disposition failure, which a newer session took over by
   * claiming the bead (UI-68r5 §3.4): the bead is `in_progress` with a
   * `session_ref` entry the failed attempt never recorded, and it still sits
   * in the waiting lane.
   *
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  async function drawYieldedBead(serial = false) {
    extra_rows = [
      row('Y-1', {
        status: 'in_progress',
        metadata: {
          route: 'quick_fix',
          session_ref: 'claude:successor-session@host'
        }
      })
    ];
    const raw = rawQueue();
    return drawBothTabs(undefined, {
      ...(serial
        ? {
            serial_lanes: [
              {
                id: 's1',
                entries: [{ bead_id: 'Y-1', added_at: NOW - HOUR }]
              }
            ]
          }
        : { queue: [...raw.queue, { bead_id: 'Y-1', added_at: NOW - HOUR }] }),
      attempts: {
        ...raw.attempts,
        'att-y1': makeAttempt({
          attempt_id: 'att-y1',
          bead_id: 'Y-1',
          status: 'failed',
          finished_at: NOW - 2 * HOUR,
          cause: 'stale_work_unresolved',
          cause_detail: { summary: 'remote_branch_owner' },
          bead_session_ref: 'claude:earlier-session@host',
          ...(serial ? { serial_lane_id: 's1' } : {})
        })
      }
    });
  }

  test('draws no serial occupant row for a bead a session took over on both tabs', async () => {
    const { worker, monitor } = await drawYieldedBead(true);

    const drawn = [worker, monitor].map(
      (mount) => mount.querySelectorAll('[data-bead-id="Y-1"]').length
    );

    expect(drawn).toEqual([1, 1]);
  });

  test('draws the same card on the worker and monitor tabs for a bead a session took over', async () => {
    const { worker, monitor } = await drawYieldedBead();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('Y-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('Y-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws a bead a session took over as one session tile with no failure on both tabs', async () => {
    const { worker, monitor } = await drawYieldedBead();

    const cards = [worker, monitor].map((mount) =>
      Array.from(mount.querySelectorAll('[data-bead-id="Y-1"]')).map(
        (card) => ({
          failed: (card.textContent || '').includes('⚠ 실패'),
          discard: card.querySelector('.rtile__discard') !== null,
          resume: card.querySelector('.rtile__resume') !== null
        })
      )
    );

    expect(cards).toEqual([
      [{ failed: false, discard: false, resume: false }],
      [{ failed: false, discard: false, resume: false }]
    ]);
  });
});

/**
 * @param {string} state
 * @param {number|null} started_at
 * @param {string|null} operation_state
 * @param {boolean} [live]
 */
async function drawDirectDeploy(
  state,
  started_at,
  operation_state,
  live = false
) {
  const bead_id = 'DW-1';
  const attempt_id = 'att-dw1';
  const head_sha = 'c'.repeat(40);
  vi.mocked(workerRepoId).mockReturnValue(WS);
  teardown.push(() => vi.mocked(workerRepoId).mockReset());
  extra_rows = [row(bead_id, { status: 'resolved' })];
  const raw = rawQueue();
  const { worker, monitor } = await drawBothTabs(
    undefined,
    {
      interactive_sessions: live
        ? {
            'repo-op:deploy-wait:resolve': {
              bead_id: 'repo-op:deploy-wait',
              kind: 'resolve',
              provider: 'codex',
              turn_state: 'running',
              state: 'live',
              settled_at: null,
              launched_at: NOW - HOUR,
              tmux_session: 'inquiry',
              tmux_window: 'deploy',
              conversation: { early_diagnosis: true }
            }
          }
        : {},
      queue: [...raw.queue, { bead_id, added_at: NOW - 2 * HOUR }],
      repo_operations: operation_state
        ? {
            'deploy-wait': {
              schema: 1,
              kind: 'deploy',
              repo_id: WS,
              target_base: 'main',
              target_sha: head_sha,
              subjects: [{ bead_id, merged_sha: head_sha }],
              state: ['held', 'exited', 'readback'].includes(operation_state)
                ? 'running'
                : operation_state,
              ...(operation_state === 'exited' || operation_state === 'readback'
                ? { exit_code: 0 }
                : {}),
              ...(operation_state === 'readback'
                ? {
                    execution_hold: 'deployment_unconfirmed',
                    hold_reason: 'deployment_readback_failed'
                  }
                : {}),
              ...(operation_state === 'held'
                ? {
                    execution_hold: 'deployment_unconfirmed',
                    hold_reason: 'timeout:aligned',
                    early_diagnosis_at: NOW - 2 * HOUR,
                    exit_code: 124
                  }
                : {}),
              attempt_id: 'deploy-attempt'
            }
          }
        : {},
      attempts: {
        ...raw.attempts,
        [attempt_id]: makeAttempt({
          attempt_id,
          bead_id,
          status: 'waiting',
          cause: 'landing_deploy_wait',
          quickfix_lane: true,
          started_at: NOW - 2 * HOUR,
          finished_at: NOW - HOUR,
          quickfix_landing: {
            cursor:
              state === 'succeeded' ? 'post_merge_jobs' : 'repo_operations',
            head_sha,
            reason: null,
            deploy_wait: {
              state:
                /** @type {'queued'|'running'|'succeeded'|'retry_pending'} */ (
                  state
                ),
              started_at: operation_state ? NOW - HOUR : started_at,
              repo: WS,
              target_base: 'main',
              bead_id,
              attempt_id,
              merged_sha: head_sha,
              operation_id: 'deploy-wait'
            }
          }
        })
      }
    },
    undefined,
    [bead_id]
  );
  return { worker, monitor, bead_id };
}

/** @param {boolean} [restore] */
async function drawDeploymentQueue(restore = false) {
  const { deploymentFixture } =
    await import('../../../server/worker/deploy-exclusion-fixture.js');
  const env = await deploymentFixture(WS);
  if (restore) {
    await env.coordinator.excludeDeploy('cancel', env.requestFor('b'));
    await env.coordinator.excludeDeploy('skip-deploy', env.requestFor('a'));
  }
  const current = restore ? env.open() : env;
  vi.mocked(workerRepoId).mockReturnValue(WS);
  vi.mocked(workerRepoOperationCoordinator).mockReturnValue(
    current.coordinator
  );
  teardown.push(() => {
    vi.mocked(workerRepoId).mockReset();
    vi.mocked(workerRepoOperationCoordinator).mockReset();
    vi.unstubAllGlobals();
  });
  const queue = current.snapshot();
  const key = 'repo-op:' + env.ids.a;
  extra_rows = ['Demo-a', 'Demo-b', 'Demo-c'].map((id) =>
    row(id, { status: 'resolved' })
  );
  const views = await drawBothTabs(
    undefined,
    {
      attempts: queue.attempts,
      queue: queue.queue,
      revision: queue.revision,
      repo_operations: queue.repo_operations,
      interactive_sessions: {
        [key + ':resolve']: {
          bead_id: key,
          kind: 'resolve',
          state: 'live',
          settled_at: null,
          launched_at: NOW - HOUR,
          tmux_session: 'inquiry',
          tmux_window: 'deploy',
          conversation: { early_diagnosis: true }
        }
      }
    },
    undefined,
    ['Demo-a', 'Demo-b']
  );
  return { ...views, queue, env };
}

test.each([true, false])(
  'restores confirmed deployment exclusions without a live result in either tab (mobile=%s)',
  async (mobile) => {
    vi.stubGlobal('matchMedia', () => ({
      matches: mobile,
      addEventListener() {},
      removeEventListener() {}
    }));

    const { worker, monitor } = await drawDeploymentQueue(true);

    for (const mount of [worker, monitor]) {
      const cards = cardsByBead(mount);
      for (const [id, label] of [
        ['Demo-a', '배포 생략 접수 · 정리 진행 중'],
        ['Demo-b', '배포 대기를 취소했습니다']
      ]) {
        const card = cards.get(id);
        expect(card?.textContent).toContain(label);
        expect(card?.textContent).not.toContain('배포 결과 확인 중');
        expect(
          card?.querySelector('.merge-live, [data-deploy-action]')
        ).toBeNull();
      }
      expect(
        cards.get('Demo-c')?.querySelector('[data-deploy-action]')
      ).toBeTruthy();
    }
  }
);

test('discards a deployment confirmation after a newer queue revision arrives', async () => {
  const { worker, queueStore, queue } = await drawDeploymentQueue();
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const button = /** @type {HTMLButtonElement} */ (
    cardsByBead(worker).get('Demo-b')?.querySelector('[data-deploy-action]')
  );
  button.click();
  const confirm = /** @type {HTMLButtonElement} */ (
    document.querySelector('.deploy-exclusion .op-btn--warn')
  );

  queueStore.set(
    overTheWire({ ...queueStore.get(), revision: queue.revision + 1 })
  );
  confirm.click();

  expect(request).not.toHaveBeenCalled();
  expect(document.querySelector('.deploy-exclusion')).toBeNull();
});

test('uses the selected repository for a duplicate deployment card and only reads after a lost response', async () => {
  const { monitor, pipelineStore, env } = await drawDeploymentQueue();
  const other = path.join(tmp_root, 'repo-b');
  const original = pipelineStore.get()?.[0];
  const twin = overTheWire(original);
  twin.root_dir = other;
  twin.name = 'repo-b';
  for (const card of Object.values(
    /** @type {Record<string,any>} */ (twin.deploy_cards)
  )) {
    card.target.root_dir = other;
  }
  const state = pipelineStore.getWorkspacesState()[0];
  pipelineStore.set(
    [original ?? {}, twin],
    [state, { ...state, root_dir: other }]
  );
  const requests = vi.fn(
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      if (init.method === 'POST') {
        throw new Error('connection closed');
      }
      return Response.json({
        ok: true,
        deploy_cards: { [env.ids.a]: { reason: url, receipt: null } }
      });
    }
  );
  vi.stubGlobal('fetch', requests);
  const cards = Array.from(
    monitor.querySelectorAll('.rtile[data-bead-id="Demo-a"]')
  );
  expect(cards).toHaveLength(2);
  const selected = cards.find(
    (el) => el.getAttribute('data-root-dir') === other
  );
  const button = /** @type {HTMLButtonElement} */ (
    selected?.querySelector('[data-deploy-action]')
  );
  button.click();

  const confirm = /** @type {HTMLButtonElement} */ (
    document.querySelector('.deploy-exclusion .op-btn--warn')
  );
  expect(document.querySelector('.deploy-exclusion')?.textContent).toContain(
    other
  );
  confirm.click();
  confirm.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('적용 여부 미확인')
  );

  expect(requests).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(requests.mock.calls[0][1].body))).toMatchObject({
    root_dir: other,
    bead_id: 'Demo-a',
    operation_id: env.ids.a
  });
  expect(requests.mock.calls[1][0]).toBe(
    '/api/worker/queue?root_dir=' + encodeURIComponent(other)
  );
  expect(requests.mock.calls[1][1].method).toBeUndefined();
});

test('confirms a single deployment from either tab', async () => {
  const { worker, monitor, queue } = await drawDeploymentQueue();
  const post = vi.fn(
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => ({
      ok: url.startsWith('/api/worker/') && init.method === 'POST',
      json: async () => ({ applied: true })
    })
  );
  vi.stubGlobal('fetch', post);

  for (const mount of [worker, monitor]) {
    const cards = cardsByBead(mount);
    expect(cards.get('Demo-a')?.textContent).toContain('해소 세션 열기');
    for (const [id, action] of [
      ['Demo-a', 'skip-deploy'],
      ['Demo-b', 'cancel']
    ]) {
      post.mockClear();
      const button = /** @type {HTMLButtonElement} */ (
        cards.get(id)?.querySelector('[data-deploy-action]')
      );
      expect(button?.dataset.deployAction).toBe(action);
      button.click();
      const dialog = /** @type {HTMLDialogElement} */ (
        document.querySelector('.deploy-exclusion')
      );
      expect(dialog.textContent).toContain(id);
      expect(dialog.textContent).toContain(WS);
      dialog.querySelector('button')?.click();
      expect(post).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(button);
      button.click();
      const confirm = /** @type {HTMLButtonElement} */ (
        document.querySelector('.deploy-exclusion .op-btn--warn')
      );
      confirm.click();
      confirm.click();
      await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
      const [url, init] = post.mock.calls[0];
      expect(url).toBe('/api/worker/repo-operations/' + action);
      expect(JSON.parse(String(init.body))).toMatchObject({
        bead_id: id,
        root_dir: WS,
        confirmed: true,
        expected_revision: queue.revision
      });
      await Promise.resolve();
    }
  }
});

test('releases only the confirmed deployment from the matching workspace in both tabs', async () => {
  const { worker, monitor, bead_id } = await drawDirectDeploy(
    'running',
    null,
    'held'
  );
  const confirm = vi.spyOn(globalThis, 'confirm');
  teardown.push(() => confirm.mockRestore());

  for (const view of [worker, monitor]) {
    const send = view === worker ? workerTransport : monitorTransport;
    const button = /** @type {HTMLButtonElement} */ (
      cardsByBead(view)
        .get(bead_id)
        ?.querySelector('button.worker-repo-op__confirm-deployment')
    );
    confirm.mockReturnValueOnce(false).mockReturnValueOnce(true);
    send.mockClear();
    button.click();
    expect(send).not.toHaveBeenCalled();
    button.click();

    expect(send).toHaveBeenCalledExactlyOnceWith(
      'worker-repo-operation-confirm-deployment',
      expect.objectContaining({
        repo_id: WS,
        operation_id: 'deploy-wait',
        attempt_id: 'deploy-attempt',
        target_sha: 'c'.repeat(40),
        confirmed: true,
        ...(view === monitor ? { root_dir: WS } : {})
      })
    );
  }
});

test.each(['exited', 'readback'])(
  'distinguishes a direct deployment exit from service success (%s)',
  async (state) => {
    const { worker, monitor, bead_id } = await drawDirectDeploy(
      'running',
      NOW - HOUR,
      state
    );

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get(bead_id);
      expect(card?.textContent).toContain('배포 결과 확인 필요');
      expect(card?.textContent).toContain(
        '배포 실행은 끝났지만 서비스에 반영됐는지 확인되지 않았습니다.'
      );
      expect(
        card?.querySelector('[role=progressbar],.rtile__elapsed')
      ).toBeNull();
      expect(!!card?.querySelector('.worker-repo-op__confirm-deployment')).toBe(
        state === 'readback'
      );
    }
  }
);

test('focuses the existing diagnosis without opening a second session from either card', async () => {
  const { worker, monitor, bead_id } = await drawDirectDeploy(
    'running',
    null,
    'held',
    true
  );

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get(bead_id);
    const button = /** @type {HTMLButtonElement} */ (
      card?.querySelector('button.worker-repo-op__resolve')
    );
    expect(card?.textContent).toContain(
      '자동 해소 세션 열림 · Codex · 원인 확인 중'
    );
    expect(
      card?.querySelector('.worker-mini__badge')?.textContent
    ).not.toContain('진단');
    expect(button.textContent?.trim()).toBe('해소 세션 열기');
    expect(
      card?.querySelector('.worker-repo-op__confirm-deployment')
    ).toBeNull();
    button.click();
  }

  for (const send of [workerTransport, monitorTransport]) {
    expect(send).toHaveBeenCalledWith(
      'worker-resolve-in-session',
      expect.objectContaining({
        operation_id: 'deploy-wait',
        focus_only: 'resolve',
        focus_started: NOW - HOUR
      })
    );
  }
});

test('opens the exact held deployment for diagnosis from either card', async () => {
  const { worker, monitor, bead_id } = await drawDirectDeploy(
    'running',
    null,
    'held'
  );

  for (const view of [worker, monitor]) {
    const button = cardsByBead(view)
      .get(bead_id)
      ?.querySelector('button.worker-repo-op__resolve');
    /** @type {HTMLButtonElement} */ (button).click();
    expect(
      cardsByBead(view)
        .get(bead_id)
        ?.querySelector('button.worker-repo-op__resolve:disabled')
    ).not.toBeNull();
  }

  for (const send of [workerTransport, monitorTransport]) {
    expect(send).toHaveBeenCalledWith(
      'worker-resolve-in-session',
      expect.objectContaining({
        repo_id: WS,
        operation_id: 'deploy-wait',
        attempt_id: 'deploy-attempt',
        target_sha: 'c'.repeat(40),
        expected_revision: expect.any(Number)
      })
    );
  }
});

test.each([
  ['queued', '배포 대기', null, null],
  ['retry_pending', '배포 재시도 대기', null, null],
  ['running', '배포 상태 확인 필요', NOW - HOUR, null],
  ['running', '배포 상태 확인 필요', null, null],
  ['running', '배포 재시도 대기', null, 'retry_pending'],
  ['running', '배포 실패', null, 'failed'],
  ['running', '배포 성공 · 정리 대기', null, 'succeeded'],
  ['running', '배포 시간 초과 · 서비스 확인 필요', null, 'held'],
  ['succeeded', '착지 정리 중', null, null]
])(
  'renders a direct landing deploy in both tabs (%s, %s, %s, record %s)',
  async (state, label, started_at, operation_state) => {
    const { worker, monitor, bead_id } = await drawDirectDeploy(
      state,
      started_at,
      operation_state
    );

    for (const view of [worker, monitor]) {
      expect(view.querySelectorAll(`[data-bead-id="${bead_id}"]`)).toHaveLength(
        1
      );
      const card = cardsByBead(view).get(bead_id);
      expect(card?.textContent).toContain(label);
      const check = card?.querySelector(
        'button.worker-repo-op__confirm-deployment'
      );
      const diagnose = card?.querySelector('button.worker-repo-op__resolve');
      if (operation_state === 'held') {
        expect(check?.textContent?.trim()).toBe('배포 확인 후 보류 해제');
        expect(diagnose?.textContent?.trim()).toBe('세션에서 해결');
      } else {
        expect(check).toBeNull();
        expect(diagnose).toBeNull();
      }
      expect(card?.textContent).not.toMatch(
        /정리 재시도|선행 대기|🚀|상세 로그/
      );
      if (operation_state !== 'failed') {
        expect(card?.textContent).not.toContain('실패');
      }
      expect(
        card?.querySelector('.rtile__resolve, .rtile__handoff, .rtile__resume')
      ).toBeNull();
      expect(
        card?.querySelector('.rtile__elapsed')?.getAttribute('data-ts') ?? null
      ).toBeNull();
    }
  }
);

test.each([false, true])(
  'binds only an unambiguous quick_fix verification in both tabs (ambiguous=%s)',
  async (ambiguous) => {
    const bead_id = 'QV-1';
    const head_sha = 'f'.repeat(40);
    const raw = rawQueue();
    const check = {
      schema: 1,
      kind: 'verify',
      state: 'running',
      repo_id: WS,
      target_base: 'main',
      target_sha: head_sha,
      verify_stage: 'post_merge',
      subjects: [{ bead_id, merged_sha: head_sha }],
      started_at: NOW - 5000
    };
    extra_rows = [row(bead_id, { status: 'resolved' })];

    const { worker, monitor } = await drawBothTabs(
      undefined,
      {
        queue: [...raw.queue, { bead_id, added_at: NOW - HOUR }],
        attempts: {
          ...raw.attempts,
          verify: makeAttempt({
            attempt_id: 'verify',
            bead_id,
            status: 'running',
            started_at: NOW - HOUR,
            quickfix_lane: true,
            quickfix_landing: {
              cursor: 'repo_operations',
              head_sha,
              reason: null
            }
          })
        },
        repo_operations: {
          check,
          other: {
            ...check,
            subjects: [
              { bead_id, merged_sha: ambiguous ? head_sha : 'a'.repeat(40) }
            ]
          }
        }
      },
      undefined,
      [bead_id]
    );

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get(bead_id);
      if (ambiguous) {
        expect(card?.querySelector('.merge-live')).toBeNull();
        continue;
      }
      expect(card?.querySelector('.merge-live')?.textContent).toContain('검증');
      expect(card?.querySelector('.merge-live__indeterminate')).toBeTruthy();
      expect(card?.querySelector('.rtile__elapsed')).toBeNull();
    }
  }
);

test.each([false, true])(
  'opens only the current quick_fix deployment from either tab (mobile=%s)',
  checkCurrentDeployment
);

/** @param {boolean} mobile */
async function checkCurrentDeployment(mobile) {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  vi.stubGlobal('matchMedia', () => ({
    matches: mobile,
    addEventListener() {},
    removeEventListener() {}
  }));
  teardown.push(() => vi.unstubAllGlobals());
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.mocked(workerRepoId).mockReturnValue(WS);
  teardown.push(() => vi.mocked(workerRepoId).mockReset());
  const bead_id = 'DW-2';
  const attempt_id = 'att-dw2';
  const head_sha = 'e'.repeat(40);
  const log_path = path.join(tmp_root, 'current.log');
  const request = {
    schema: 1,
    kind: 'deploy',
    repo_id: WS,
    target_base: 'main',
    target_sha: head_sha,
    subjects: [{ bead_id, merged_sha: head_sha }],
    state: 'failed',
    attempt_id: 'previous',
    log_path: path.join(tmp_root, 'old.log')
  };
  const current = {
    ...request,
    state: 'running',
    retry_of: 'original',
    attempt_id: 'current',
    started_at: NOW - 50000,
    log_path
  };
  const raw = rawQueue();
  extra_rows = [row(bead_id, { status: 'resolved' })];
  const queue = {
    queue: [...raw.queue, { bead_id, added_at: NOW - HOUR }],
    attempts: {
      ...raw.attempts,
      [attempt_id]: makeAttempt({
        attempt_id,
        bead_id,
        status: 'waiting',
        cause: 'landing_deploy_wait',
        quickfix_lane: true,
        repo: WS,
        target_base: 'main',
        quickfix_landing: {
          cursor: 'repo_operations',
          head_sha,
          reason: null,
          deploy_wait: {
            repo: WS,
            target_base: 'main',
            attempt_id,
            bead_id,
            merged_sha: head_sha,
            state: 'running',
            operation_id: 'original',
            started_at: NOW - HOUR
          }
        }
      })
    },
    repo_operations: { original: request, successor: current }
  };
  const get = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input) => {
      const query = new URL(String(input), 'http://localhost').searchParams;
      return Response.json(
        query.get('view') === 'summary'
          ? {
              ok: true,
              status: 'running',
              attempt: { id: 'current', started_at: NOW - 12000, offset: 0 },
              line: 'building bundle',
              typical_ms: mobile ? null : 24000,
              step: { name: '번들 생성', index: 2, total: 5 }
            }
          : {
              ok: true,
              path: log_path,
              running: true,
              attempts: [],
              preamble: []
            }
      );
    });

  const { worker, monitor } = await drawBothTabs(undefined, queue, undefined, [
    bead_id
  ]);

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get(bead_id);
    expect(card?.textContent).toContain('🚀 배포 중');
    await vi.waitFor(() =>
      expect(card?.textContent).toContain('building bundle')
    );
    expect(card?.textContent).toMatch(/번들 생성\s*2\/5.*12초째/s);
    const bar = card?.querySelector('[role=progressbar]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('40');
    expect(card?.querySelector('.rtile__elapsed')).toBeNull();
    const button = card?.querySelector('button.merge-live__open');
    expect(button?.getAttribute('data-log-path')).toBe(log_path);
    expect(button?.textContent).toContain('상세 로그');
    /** @type {HTMLButtonElement} */ (button).click();
  }
  expect(
    get.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter((url) => url.pathname === '/api/repo-ops-log')
      .map((url) => url.searchParams.get('id'))
  ).toEqual(['successor', 'successor', 'successor']);
  const consumed = /** @type {any} */ (
    decorateQueue(WS, {
      ...queue,
      repo_operations: {
        original: request,
        successor: {
          ...current,
          retry: { consumed_key: ['a', 'b', 'c'], first_failed_at: NOW - 30000 }
        }
      }
    })
  );
  expect(consumed.attempts[attempt_id].quickfix_deploy.started_at).toBeNull();
  expect(consumed.attempts[attempt_id].quickfix_deploy).toMatchObject({
    attempt_id: 'current',
    first_failed_at: NOW - 30000
  });
  for (const mismatch of [
    { repo_id: '/other' },
    { attempt_id: ['current'] },
    { attempt_id: ' ' },
    { target_sha: 'f'.repeat(40) },
    { target_base: 'other' },
    { kind: 'verify' }
  ]) {
    const projected = /** @type {any} */ (
      decorateQueue(WS, {
        ...queue,
        repo_operations: {
          original: request,
          successor: { ...current, ...mismatch }
        }
      })
    );
    expect(projected.attempts[attempt_id].quickfix_deploy).toBeUndefined();
  }
  expect(queue.attempts[attempt_id]).not.toHaveProperty('quickfix_deploy');
}

describe('deploy condition wait card parity between the Worker and Monitor tabs (dotfiles-rnyd9)', () => {
  /**
   * CW-1's quick_fix landing stopped at its deploy step on a `[deploy]` exit
   * 75: the attempt stays `failed` for the settlement resume, and the card
   * reads it as a wait.
   *
   * @param {boolean} [fix_wait]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  function drawConditionWait(fix_wait = false) {
    extra_rows = [
      row('CW-1', { status: 'resolved', metadata: { route: 'quick_fix' } })
    ];
    const raw = rawQueue();
    return drawBothTabs(
      undefined,
      {
        fix_waits: fix_wait
          ? {
              'CW-1': {
                bead_id: 'dotfiles-fix',
                state: 'waiting',
                entered_at: NOW - HOUR
              }
            }
          : {},
        queue: [...raw.queue, { bead_id: 'CW-1', added_at: NOW - HOUR }],
        attempts: {
          ...raw.attempts,
          'att-c1': makeAttempt({
            attempt_id: 'att-c1',
            bead_id: 'CW-1',
            status: 'failed',
            started_at: NOW - 2 * HOUR,
            finished_at: NOW - HOUR,
            quickfix_lane: true,
            quickfix_landing: {
              cursor: 'repo_operations',
              head_sha: 'c'.repeat(40),
              reason: 'condition_wait'
            },
            cause: 'quickfix_landing_failed:condition_wait',
            cause_detail: { summary: 'live checkout has uncommitted edits' }
          })
        }
      },
      undefined,
      ['CW-1']
    );
  }

  test('draws the fix wait id and remaining limit identically on both tabs', async () => {
    const { worker, monitor } = await drawConditionWait(true);

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('CW-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('CW-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    expect(worker_card.textContent).toContain('수정 대기 · dotfiles-fix');
    expect(worker_card.textContent).toContain('47시간');
  });

  test('draws the same condition-wait card on the worker and monitor tabs', async () => {
    const { worker, monitor } = await drawConditionWait();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('CW-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('CW-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws the ⏳ 배포 조건 대기 chip and the 대기 status on both tabs', async () => {
    const { worker, monitor } = await drawConditionWait();

    const cards = [worker, monitor].map((mount) => {
      const card = /** @type {HTMLElement} */ (
        mount.querySelector('.rtile[data-bead-id="CW-1"]')
      );
      return {
        chip: card.querySelector('.rtile__failure-badge')?.textContent?.trim(),
        status: card.querySelector('.rtile__elapsed')?.textContent?.trim(),
        danger: card.classList.contains('rtile--failed')
      };
    });

    const expected = {
      chip: '⏳ 배포 조건 대기',
      status: '대기',
      danger: false
    };
    expect(cards).toEqual([expected, expected]);
  });
});

describe('failed tile card parity between the Worker and Monitor tabs (UI-lx9o §6)', () => {
  test('restarts only a runner mismatch without a session from both tabs', async () => {
    extra_rows = [row('FT-1'), row('FT-2')];
    const attempts = Object.fromEntries(
      ['runner_mismatch', 'remote_branch_owner'].map((summary, index) => {
        const attempt_id = `failed-${index}`;
        return [
          attempt_id,
          makeAttempt({
            attempt_id,
            bead_id: `FT-${index + 1}`,
            status: 'failed',
            finished_at: NOW - HOUR,
            cause: 'stale_work_unresolved',
            cause_detail: { summary }
          })
        ];
      })
    );

    const { worker, monitor } = await drawBothTabs(undefined, { attempts });
    for (const mount of [worker, monitor]) {
      const cards = cardsByBead(mount);
      const card = cards.get('FT-1');
      const restart = /** @type {HTMLButtonElement} */ (
        card?.querySelector('.rtile__resume')
      );
      expect(card?.querySelector('.rtile__cause')?.textContent).toContain(
        '실행기'
      );
      expect(restart.getAttribute('aria-label')).toBe('처음부터 시작');
      expect(restart.title).toContain('파일');
      expect(restart.disabled).toBe(false);
      expect(
        cards.get('FT-2')?.querySelector('.rtile__resume:disabled')
      ).toBeTruthy();
      restart.click();
    }

    for (const send of [workerTransport, monitorTransport]) {
      expect(send).toHaveBeenCalledWith(
        'worker-attempt-resume',
        expect.objectContaining({
          attempt_id: 'failed-0',
          restart: true,
          expected_revision: expect.any(Number),
          ...(send === monitorTransport ? { root_dir: WS } : {})
        })
      );
    }
  });

  /**
   * FT-1's quick_fix landing failed at its deploy step: the attempt stays
   * `failed`, and the card says it with one badge and one cause sentence.
   *
   * @param {boolean} [confirmed]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  function drawFailedLanding(confirmed = false) {
    extra_rows = [
      row('FT-1', { status: 'resolved', metadata: { route: 'quick_fix' } })
    ];
    const raw = rawQueue();
    return drawBothTabs(
      undefined,
      {
        queue: [...raw.queue, { bead_id: 'FT-1', added_at: NOW - HOUR }],
        ...(confirmed
          ? {
              repo_operations: {
                'dep-f1': {
                  schema: 1,
                  kind: 'deploy',
                  state: 'failed',
                  repo_id: WS,
                  subjects: [{ bead_id: 'FT-1', merged_sha: 'c'.repeat(40) }],
                  failure: { code: 'script_failed' }
                }
              }
            }
          : {}),
        attempts: {
          ...raw.attempts,
          'att-f1': makeAttempt({
            attempt_id: 'att-f1',
            bead_id: 'FT-1',
            status: 'failed',
            started_at: NOW - 2 * HOUR,
            finished_at: NOW - HOUR,
            quickfix_lane: true,
            quickfix_landing: {
              cursor: 'repo_operations',
              head_sha: 'c'.repeat(40),
              reason: 'script_failed',
              ...(confirmed ? { deploy_operation_id: 'dep-f1' } : {}),
              failed_step: 'repo_operations'
            },
            cause: 'quickfix_landing_failed:script_failed'
          })
        }
      },
      undefined,
      ['FT-1']
    );
  }

  test('offers session resolution and cleanup retry after confirmed deployment failure', async () => {
    const { worker, monitor } = await drawFailedLanding(true);

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get('FT-1');
      expect(card?.querySelector('.rtile__resume')?.textContent).toContain(
        '정리 재시도'
      );
      expect(card?.querySelector('.rtile__resolve')?.textContent).toContain(
        '세션에서 해결'
      );
      expect(
        card?.querySelector('.worker-repo-op__confirm-deployment')
      ).toBeNull();
    }
  });

  test('draws the same failed card on the worker and monitor tabs', async () => {
    const { worker, monitor } = await drawFailedLanding();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('FT-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('FT-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws one status badge and the cause sentence on both tabs', async () => {
    const { worker, monitor } = await drawFailedLanding();

    const cards = [worker, monitor].map((mount) => {
      const card = /** @type {HTMLElement} */ (
        mount.querySelector('.rtile[data-bead-id="FT-1"]')
      );
      return {
        badges: Array.from(
          card.querySelectorAll('.rtile__failure-badge, .wait-verdict')
        ).map((el) => el.textContent?.replace(/\s+/g, ' ').trim()),
        cause: card.querySelector('.rtile__cause')?.textContent?.trim(),
        elapsed: card.querySelector('.rtile__elapsed')
      };
    });

    const expected = {
      badges: ['⛔ 착지 실패 · 배포 실행'],
      cause: '스크립트가 0이 아닌 코드로 끝났습니다.',
      elapsed: null
    };
    expect(cards).toEqual([expected, expected]);
  });
});

describe('prerequisite wait card parity between the Worker and Monitor tabs (UI-ey6v §3.3)', () => {
  /**
   * L-1 stopped mid-implementation on the open blocker L-2 and still has the
   * failed attempt it left behind in serial lane s1, the rokit-471 shape. The
   * lane occupancy comes from the server's real `activeLaneLineages`.
   *
   * @param {Record<string, any>} [attempt_patch]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  function drawPrerequisiteWait(attempt_patch = {}) {
    extra_rows = [
      row('L-1', {
        status: 'in_progress',
        dependencies: [
          { issue_id: 'L-1', depends_on_id: 'L-2', type: 'blocks' }
        ]
      }),
      row('L-2')
    ];
    const raw = rawQueue();
    return drawBothTabs(undefined, {
      serial_lanes: [
        {
          id: 's1',
          entries: [
            { bead_id: 'L-2', added_at: NOW - 2 * HOUR },
            { bead_id: 'L-1', added_at: NOW - HOUR }
          ]
        }
      ],
      attempts: {
        ...raw.attempts,
        'att-l1-old': makeAttempt({
          attempt_id: 'att-l1-old',
          bead_id: 'L-1',
          status: 'failed',
          started_at: NOW - 4 * HOUR,
          finished_at: NOW - 3 * HOUR,
          cause: 'session_failed',
          serial_lane_id: 's1'
        }),
        'att-l1-wait': makeAttempt({
          attempt_id: 'att-l1-wait',
          bead_id: 'L-1',
          status: 'waiting',
          started_at: NOW - 2 * HOUR,
          finished_at: NOW - HOUR,
          cause: 'prerequisite_unmet',
          base_oid: 'a'.repeat(40),
          head_oid: 'b'.repeat(40),
          serial_lane_id: 's1',
          cause_detail: {
            summary: '선행 L-2가 닫혀야 합니다',
            blockers: [{ id: 'L-2', rig: null, status: 'open' }],
            bead_status: 'in_progress'
          },
          ...attempt_patch
        })
      }
    });
  }

  test('draws the same prerequisite wait card on the worker and monitor tabs', async () => {
    const { worker, monitor } = await drawPrerequisiteWait();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('L-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('L-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws the wait badge, the blocker chip and the discard on both tabs', async () => {
    const { worker, monitor } = await drawPrerequisiteWait();

    const cards = [worker, monitor].map((mount) => {
      const card = /** @type {HTMLElement} */ (cardsByBead(mount).get('L-1'));
      return {
        tile: card.classList.contains('rtile--waiting'),
        badge: card.querySelector('.wait-verdict summary')?.textContent?.trim(),
        chip: card.querySelector('.worker-dep--pred')?.textContent?.trim(),
        discard: card.querySelector('.rtile__discard')?.textContent?.trim(),
        withdraw: card.querySelector('.rtile__withdraw') !== null,
        session: card.querySelector('.rtile__resolve') !== null
      };
    });

    const expected = {
      tile: true,
      badge: '⛓ 선행 대기',
      chip: '⛓ L-2',
      discard: '폐기',
      withdraw: false,
      session: false
    };
    expect(cards).toEqual([expected, expected]);
  });

  test.each(['prerequisite_unmet', 'session_recovery_wait'])(
    'draws one serial ghost beside the tile for %s on both tabs',
    async (cause) => {
      const { worker, monitor } = await drawPrerequisiteWait({ cause });

      const drawn = [worker, monitor].map((mount) => {
        const ghosts = mount.querySelectorAll(
          '.worker-mini--ghost[data-bead-id="L-1"]'
        );
        const ghost = ghosts[0];
        return {
          ghosts: ghosts.length,
          tile: mount.querySelector('.rtile[data-bead-id="L-1"]') !== null,
          head: mount.querySelector('[data-bead-id="L-2"]') !== null,
          badge: ghost?.textContent?.includes('대기 · 점유'),
          draggable: ghost?.getAttribute('draggable'),
          queue_index: ghost?.getAttribute('data-queue-index'),
          count: ghost
            ?.closest('.worker-pane')
            ?.querySelector('.worker-pane__count')
            ?.textContent?.trim()
        };
      });

      const expected = {
        ghosts: 1,
        tile: true,
        head: true,
        badge: true,
        draggable: 'false',
        queue_index: null,
        count: '2'
      };
      expect(drawn).toEqual([expected, expected]);
    }
  );
});

describe('placement recommendation parity (UI-izba §4.7)', () => {
  /** @returns {Record<string, any>} */
  function placementPatch() {
    return {
      placement_status: { 'C-1': { state: 'ready', done: 1, total: 1 } },
      placement_relations: {}
    };
  }

  test('puts the recommendation immediately before manual placement in both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, placementPatch());

    for (const tab of [worker, monitor]) {
      const button = tab.querySelector(
        '.worker-card[data-bead-id="C-1"] .worker-card__recommend'
      );
      expect(
        button?.nextElementSibling?.classList.contains('worker-card__place')
      ).toBe(true);
    }
  });

  test('keeps every other chip, badge and button the same with placement material', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, placementPatch());

    expect(partsByBead(cardsByBead(monitor), SHARED_BEADS)).toEqual(
      partsByBead(cardsByBead(worker), SHARED_BEADS)
    );
  });

  /**
   * The Bead and checkbox state on each preview card.
   *
   * @param {Element} root
   * @returns {Array<Record<string, unknown>>}
   */
  function planIncludes(root) {
    return Array.from(root.querySelectorAll('.worker-plan__include')).map(
      (node) => {
        const box = /** @type {HTMLInputElement} */ (node);
        const holder = box.closest('.worker-card--preview');
        return {
          id: box.getAttribute('data-bead-id'),
          on_card: holder?.classList.contains('worker-card--preview'),
          text: (holder?.textContent || '').replace(/\s+/g, ' ').trim(),
          checked: box.checked,
          disabled: box.disabled,
          reference: holder?.classList.contains('worker-card--reference')
        };
      }
    );
  }

  /**
   * @param {Element} root
   * @param {string} selector
   */
  function press(root, selector) {
    /** @type {HTMLElement} */ (root.querySelector(selector)).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
  }

  test('draws the same preview checkboxes and pending candidate status on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      placement_status: {
        'C-1': { state: 'ready', done: 1, total: 1 },
        'C-2': { state: 'pending', reason: 'judging', done: 0, total: 1 }
      },
      placement_relations: {}
    });

    press(worker, '.worker-plan__open');
    press(monitor, '.mon-plan__open');

    const worker_boxes = planIncludes(
      /** @type {Element} */ (worker.querySelector('#worker-pane-queue'))
    );
    expect(worker_boxes.map((box) => [box.id, box.on_card])).toEqual([
      ['C-1', true]
    ]);
    expect(
      planIncludes(
        /** @type {Element} */ (
          monitor.querySelector(
            `#monitor-queue .mon2-sec--queue[data-root-dir="${WS}"]`
          )
        )
      )
    ).toEqual(worker_boxes);
    expect(
      [worker, monitor].map((mount) =>
        mount
          .querySelector('.worker-card[data-bead-id="C-2"] .worker-plan__state')
          ?.textContent?.trim()
      )
    ).toEqual([
      '판정 전 · jev 판정 중 (1쌍 중 0쌍 완료)',
      '판정 전 · jev 판정 중 (1쌍 중 0쌍 완료)'
    ]);
  });

  /**
   * The cards one waiting lane draws, in order: a lane row by its Bead id, a
   * preview or moved card as `preview:<id>`.
   *
   * @param {Element} root
   * @param {string} selector - The lane's drop zone.
   * @returns {string[]}
   */
  function laneSequence(root, selector) {
    const zone = root.querySelector(selector);
    return zone
      ? Array.from(
          zone.querySelectorAll(':scope > :not(.worker-pane__empty)'),
          (node) =>
            node.hasAttribute('data-preview-id')
              ? `preview:${node.getAttribute('data-preview-id')}`
              : node.getAttribute('data-bead-id') || ''
        )
      : [];
  }

  test('lays the same preview cards in the same lane order on both tabs (UI-5cmo §3.3)', async () => {
    const { placementPairKey } =
      await import('../../../server/placement/wire.js');
    const key = placementPairKey('C-1', 'Q-1');
    const { worker, monitor } = await drawBothTabs(undefined, {
      serial_lanes: [{ id: 's1', entries: [] }],
      placement_status: {
        'C-1': { state: 'ready', done: 1, total: 1 },
        'C-2': { state: 'ready', done: 1, total: 1 }
      },
      placement_relations: {
        [key]: {
          a: 'C-1',
          b: 'Q-1',
          relation: 'conflict',
          source: 'jev',
          confidence: 0.95,
          jev_choice: 'conflict',
          judged_at: NOW - HOUR
        }
      }
    });

    press(worker, '.worker-plan__open');
    press(monitor, '.mon-plan__open');

    const lanes = [
      [
        '[data-drop="parallel"]',
        `[data-drop="parallel"][data-root-dir="${WS}"]`
      ],
      [
        '[data-drop="repo-serial"][data-lane-id="s1"]',
        `[data-drop="repo-serial"][data-root-dir="${WS}"][data-lane-id="s1"]`
      ]
    ];
    const worker_lanes = lanes.map(([selector]) =>
      laneSequence(worker, selector)
    );
    expect(worker_lanes).toEqual([
      ['R-1', 'S-1', 'Q-1', 'E-1', 'preview:C-2'],
      ['preview:C-1']
    ]);
    expect(
      lanes.map(([, selector]) => laneSequence(monitor, selector))
    ).toEqual(worker_lanes);
  });

  test('keeps card recommendations available alongside repository controls', async () => {
    const { monitor } = await drawBothTabs(undefined, placementPatch());

    press(monitor, '.mon-plan__open');

    expect(
      monitor.querySelector(`.mon-plan__head[data-root-dir="${WS}"]`)
    ).not.toBeNull();
    expect(monitor.querySelector('.worker-card__recommend')).not.toBeNull();
  });
});

describe('session-inquiry row parity between the Worker and Monitor tabs (UI-gske §3.4)', () => {
  const ID = 'si-0123456789ab';

  /** @returns {Record<string, any>} */
  function inquiryPatch() {
    return {
      session_inquiries: {
        [ID]: {
          id: ID,
          repo: WS,
          ref: 'refs/set-aside/main/sync-1',
          session_id: '11111111-2222-4333-8444-555555555555',
          runner: 'claude',
          cwd: WS,
          summary: '보관한 묶음을 다시 적용할까요?',
          bundles: [{ title: '설정 변경', paths: ['a.js'], reason: '충돌' }],
          related_beads: ['C-1'],
          state: 'waiting',
          created_at: NOW - HOUR,
          updated_at: NOW - HOUR,
          notified_at: NOW - HOUR,
          auto_resume_consumed: [],
          liveness: { state: 'dead', at: NOW - 60 * 1000, tmux: null },
          closed_reason: null,
          note: null
        }
      }
    };
  }

  /**
   * Open the 저장소 작업 drawer of the fixture repository on both tabs: the
   * Worker strip and the Monitor `⚠ N` badge.
   *
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  async function openBothDrawers() {
    vi.mocked(workerAttached).mockReturnValue(true);
    const mounts = await drawBothTabs(undefined, inquiryPatch());
    /** @type {HTMLElement} */ (
      mounts.worker.querySelector('.worker-repo-strip')
    ).click();
    /** @type {HTMLElement} */ (
      mounts.monitor.querySelector('[data-act="repo-ops"]')
    ).click();
    return mounts;
  }

  afterEach(() => {
    vi.mocked(workerAttached).mockImplementation(() => false);
  });

  test('targets the same repository from both automatic resolution controls', async () => {
    const { worker, monitor } = await openBothDrawers();

    for (const mount of [worker, monitor]) {
      const input = /** @type {HTMLInputElement} */ (
        mount.querySelector(
          '.worker-repo-drawer [data-seam="repo-ops-auto-resolve"]'
        )
      );
      input.click();
    }

    for (const send of [workerTransport, monitorTransport]) {
      expect(send).toHaveBeenCalledWith(
        'worker-queue-set-repo-ops-auto-resolve',
        { root_dir: WS, expected_revision: expect.any(Number), enabled: true }
      );
    }
  });

  test('draws the same drawer row on both tabs', async () => {
    const { worker, monitor } = await openBothDrawers();

    const rows = [worker, monitor].map((mount) =>
      mount.querySelector(`li[data-inquiry-id="${ID}"]`)
    );

    expect(rows[0]).not.toBeNull();
    expect(partsOf(/** @type {HTMLElement} */ (rows[1]))).toEqual(
      partsOf(/** @type {HTMLElement} */ (rows[0]))
    );
    expect(
      rows[0]?.querySelector('.worker-session-inquiry__resolve')?.textContent
    ).toContain('세션에서 이어가기');
  });

  test('counts the open row in the same unresolved number on both tabs', async () => {
    vi.mocked(workerAttached).mockReturnValue(true);
    const { worker, monitor } = await drawBothTabs(undefined, inquiryPatch());

    const worker_count = (
      worker.querySelector('.worker-repo-strip__badge')?.textContent || ''
    ).replace(/\D+/g, '');
    const monitor_count = (
      monitor.querySelector('[data-act="repo-ops"]')?.textContent || ''
    ).replace(/\D+/g, '');

    expect(worker_count).toBe('2');
    expect(monitor_count).toBe(worker_count);
  });

  test('opens the drawer at the row from the 막힘 chip entry on both tabs', async () => {
    vi.mocked(workerAttached).mockReturnValue(true);
    const { worker, monitor } = await drawBothTabs(undefined, inquiryPatch());
    HTMLElement.prototype.scrollIntoView = vi.fn();

    for (const mount of [worker, monitor]) {
      const entry = Array.from(
        mount.querySelectorAll('.wait-summary__item')
      ).find((item) => (item.textContent || '').includes('보관 main/sync-1'));
      /** @type {HTMLElement} */ (entry).click();
    }

    for (const mount of [worker, monitor]) {
      expect(
        mount
          .querySelector(`li[data-inquiry-id="${ID}"]`)
          ?.classList.contains('wait-reason--highlight')
      ).toBe(true);
    }
  });

  test('names the 막힘 chip entry by its ref on both tabs', async () => {
    vi.mocked(workerAttached).mockReturnValue(true);
    const { worker, monitor } = await drawBothTabs(undefined, inquiryPatch());

    const entries = [worker, monitor].map((mount) =>
      Array.from(mount.querySelectorAll('.wait-summary__item'))
        .map((item) => (item.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((text) => text.includes('보관 main/sync-1'))
    );

    expect(entries[0]).toHaveLength(1);
    expect(entries[1]).toEqual(entries[0]);
  });
});

describe('session-lane card parity between the Worker and Monitor tabs (UI-lbm5 §4.6)', () => {
  /**
   * 세션 레인의 여섯 모양: 후보 둘(ineligible·세션 실행 선택), 대기 하나, 실행 중
   * 하나, PR 대기 하나(ineligible + 복잡·영역), 완료 하나(세션 실행 선택).
   */
  const LANE_BEADS = ['L-1', 'L-2', 'L-3', 'L-4', 'L-5', 'L-6'];

  /**
   * Draw both tabs with the four session-lane beads laid over the fixture.
   *
   * @param {string} [provider]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  /**
   * @param {string} [provider]
   * @param {import('../../../server/worker/startup-wait.js').StartupWait|null} [startup_wait]
   */
  async function drawSessionLane(provider = 'claude', startup_wait = null) {
    extra_rows = [
      row('L-1', { labels: ['worker-ineligible'] }),
      row('L-2', {
        labels: ['session-preferred'],
        metadata: {
          route: 'quick_fix',
          session_preferred_reason: 'external_roundtrip',
          exec_lane: 'session'
        }
      }),
      row('L-3', { labels: ['worker-ineligible'] }),
      row('L-4', { status: 'in_progress', labels: ['worker-ineligible'] }),
      row('L-5', {
        status: 'resolved',
        labels: ['worker-ineligible', 'complex', 'frontend'],
        metadata: { route: 'quick_fix', complex_reason: 'hard_diagnosis' }
      }),
      row('L-6', {
        status: 'closed',
        closed_at: iso(NOW - 30 * 60 * 1000),
        labels: ['session-preferred'],
        metadata: {
          route: 'quick_fix',
          session_preferred_reason: 'user_feedback_loop',
          exec_lane: 'session'
        }
      })
    ];
    const raw = rawQueue();
    return drawBothTabs(undefined, {
      queue: [...raw.queue, { bead_id: 'L-3', added_at: NOW - HOUR }],
      pr_wait: [...raw.pr_wait, { bead_id: 'L-5', added_at: NOW - HOUR }],
      done: [...raw.done, { bead_id: 'L-6', added_at: NOW - 30 * 60 * 1000 }],
      attempts: {
        ...raw.attempts,
        // PR 대기·완료 행의 `세션` exec 칩 재료는 마지막 구현 attempt의 기록이다.
        'att-l5': makeAttempt({
          attempt_id: 'att-l5',
          bead_id: 'L-5',
          status: 'done',
          started_at: NOW - 3 * HOUR,
          finished_at: NOW - 2 * HOUR,
          exec: 'session'
        }),
        'att-l6': makeAttempt({
          attempt_id: 'att-l6',
          bead_id: 'L-6',
          status: 'done',
          started_at: NOW - 2 * HOUR,
          finished_at: NOW - HOUR,
          exec: 'session'
        }),
        'att-l4': makeAttempt({
          attempt_id: 'att-l4',
          bead_id: 'L-4',
          status: 'running',
          started_at: NOW - 20 * 60 * 1000,
          session_id: '22222222-3333-4444-8555-666666666666',
          runner: provider,
          exec: 'session',
          interactive: {
            pane_id: '%7',
            tmux_session: 'bdui-inquiry',
            tmux_window: 'L-4'
          }
        })
      },
      interactive_sessions: {
        'L-4:session_lane': {
          bead_id: 'L-4',
          kind: 'session_lane',
          provider,
          pane_id: '%7',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'L-4',
          launched_at: NOW - 20 * 60 * 1000,
          state: 'live',
          settled_at: null,
          session_id: '22222222-3333-4444-8555-666666666666',
          attempt_id: 'att-l4',
          turn_state: 'idle',
          turn_state_since: NOW - 5 * 60 * 1000,
          last_message: {
            text: '어느 쪽으로 갈까요?',
            at: NOW - 5 * 60 * 1000
          },
          conversation: {
            processed_message_at: NOW - 5 * 60 * 1000,
            result: null
          },
          ...(startup_wait ? { startup_wait } : {})
        }
      }
    });
  }

  test('draws the same chips, badges and buttons on every session-lane card', async () => {
    const { worker, monitor } = await drawSessionLane();

    const worker_cards = cardsByBead(worker);
    const monitor_cards = cardsByBead(monitor);

    expect(partsByBead(monitor_cards, LANE_BEADS)).toEqual(
      partsByBead(worker_cards, LANE_BEADS)
    );
  });

  test('draws the ineligible and 세션 실행 chips on both candidate cards', async () => {
    const { worker, monitor } = await drawSessionLane();

    const texts = [worker, monitor].map((mount) => {
      const cards = cardsByBead(mount);
      return [
        cards.get('L-1')?.textContent || '',
        cards.get('L-2')?.querySelector('[aria-pressed="true"]')?.textContent ||
          ''
      ].map((text) => text.replace(/\s+/g, ' ').trim());
    });

    for (const [l1, l2] of texts) {
      expect(l1).toContain('worker-ineligible');
      expect(l2).toContain('세션 실행');
    }
  });

  test('draws the 세션 exec chip on the waiting and running cards of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane();

    const chips = [worker, monitor].map((mount) =>
      ['L-3', 'L-4'].map((id) =>
        Array.from(
          cardsByBead(mount).get(id)?.querySelectorAll('[class*="chip"]') || []
        ).some((chip) => (chip.textContent || '').trim() === '세션')
      )
    );

    expect(chips).toEqual([
      [true, true],
      [true, true]
    ]);
  });

  test('draws the 세션 exec chip on the PR-wait and done cards of both tabs (UI-refs §4.4)', async () => {
    const { worker, monitor } = await drawSessionLane();

    const chips = [worker, monitor].map((mount) =>
      ['L-5', 'L-6'].map((id) =>
        Array.from(
          cardsByBead(mount).get(id)?.querySelectorAll('.exec-chip--session') ||
            []
        ).map((chip) => (chip.textContent || '').trim())
      )
    );

    expect(chips).toEqual([
      [['세션'], ['세션']],
      [['세션'], ['세션']]
    ]);
  });

  test('draws the slot-1 attribute chips on the waiting, running, PR-wait and done cards of both tabs (UI-refs §4.1)', async () => {
    const { worker, monitor } = await drawSessionLane();

    const attrs = [worker, monitor].map((mount) =>
      ['L-3', 'L-4', 'L-5', 'L-6'].map((id) =>
        Array.from(
          cardsByBead(mount)
            .get(id)
            ?.querySelectorAll(
              ':is(.worker-mini__head, .worker-mini__row1, .rtile__hd-main) > .worker-attrs > *'
            ) || []
        ).map((chip) => (chip.textContent || '').trim())
      )
    );

    expect(attrs[0]).toEqual([
      ['worker-ineligible'],
      ['worker-ineligible'],
      ['worker-ineligible', '복잡', 'frontend'],
      ['세션 실행']
    ]);
    expect(attrs[1]).toEqual(attrs[0]);
  });

  test('stands ▤ 세션 on the running session-lane tile of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane();

    const labels = [worker, monitor].map((mount) =>
      Array.from(
        cardsByBead(mount).get('L-4')?.querySelectorAll('button') || []
      )
        .map((button) => (button.textContent || '').trim())
        .filter((text) => text.includes('세션'))
    );

    expect(labels[0]).toEqual(['▤ 세션']);
    expect(labels[1]).toEqual(labels[0]);
  });

  test.each(['claude', 'codex'])(
    'opens the %s session-lane transcript from both tabs',
    async (provider) => {
      const { worker, monitor } = await drawSessionLane(provider);
      workerTransport.mockClear();
      monitorTransport.mockClear();

      for (const mount of [worker, monitor]) {
        const button = /** @type {HTMLElement|null} */ (
          cardsByBead(mount).get('L-4')?.querySelector('.rtile__session') ||
            null
        );
        expect(button).not.toBeNull();
        button?.click();
      }

      const session_id = '22222222-3333-4444-8555-666666666666';
      for (const transport of [workerTransport, monitorTransport]) {
        expect(transport).toHaveBeenCalledWith(
          'subscribe-session-log',
          expect.objectContaining({
            attempt_id: `session:${provider}:${session_id}`,
            session_ref: { bead_id: 'L-4', provider, session_id },
            ...(transport === monitorTransport ? { root_dir: WS } : {})
          })
        );
        expect(transport).not.toHaveBeenCalledWith(
          'worker-resolve-in-session',
          expect.anything()
        );
      }
    }
  );

  test('draws the same conversation-state line on the running tile of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane();

    const lines = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount)
          .get('L-4')
          ?.querySelector('.rtile__activity--session-lane')?.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
    );

    expect(lines[0]).toContain('확인 필요 · 어느 쪽으로 갈까요?');
    expect(lines[1]).toBe(lines[0]);
  });

  test('draws the same startup wait line on the running tile of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane('codex', {
      kind: 'hooks',
      fingerprint: 'fp-hooks',
      since: NOW - 6 * 60 * 1000,
      notified_at: null
    });

    const lines = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount)
          .get('L-4')
          ?.querySelector('.rtile__activity--session-lane')?.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
    );

    expect(lines[0]).toContain('시작 화면 대기 · 훅 확인');
    expect(lines[1]).toBe(lines[0]);
  });
});

describe('conversation startup wait parity between the Worker and Monitor tabs (UI-e5cq §3.5)', () => {
  /** K-1's live inquiry window still on a login screen. */
  function startupWaitPatch() {
    return {
      interactive_sessions: {
        'K-1:inquiry': {
          bead_id: 'K-1',
          kind: 'inquiry',
          provider: 'claude',
          pane_id: '%9',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'K-1',
          launched_at: NOW - 10 * 60 * 1000,
          state: 'live',
          settled_at: null,
          session_id: 'sid-k1',
          attempt_id: 'att-k1',
          startup_wait: {
            kind: 'login',
            fingerprint: 'fp-login',
            since: NOW - 6 * 60 * 1000,
            notified_at: null
          }
        }
      }
    };
  }

  test('draws the same startup wait badge tail and title on the K-1 card of both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(
      undefined,
      startupWaitPatch(),
      undefined,
      ['K-1']
    );

    const badges = [worker, monitor].map((mount) => {
      const badge = /** @type {HTMLElement|null|undefined} */ (
        cardsByBead(mount)
          .get('K-1')
          ?.querySelector('.interactive-session-badge')
      );
      return {
        text: (badge?.textContent || '').replace(/\s+/g, ' ').trim(),
        title: badge?.title || ''
      };
    });

    expect(badges[0].text).toContain('시작 화면 대기');
    expect(badges[0].title).toContain('시작 화면 대기 · 로그인');
    expect(badges[1]).toEqual(badges[0]);
  });

  test('draws the same K-1 card with a startup wait on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(
      undefined,
      startupWaitPatch(),
      undefined,
      ['K-1']
    );

    const parts = [worker, monitor].map((mount) =>
      partsOf(/** @type {HTMLElement} */ (cardsByBead(mount).get('K-1')))
    );

    expect(parts[1]).toEqual(parts[0]);
  });
});

describe('takeover handback card parity between the Worker and Monitor tabs (UI-3713 §3.3)', () => {
  /**
   * K-1's parked attempt after its 멈춤 conversation ended in
   * `이 대화에서 마무리`: still live, or with its window closed, and the
   * server's handback flag either way.
   *
   * @param {'live'|'closed'} window_state
   * @param {boolean} handback_allowed
   * @returns {Record<string, any>}
   */
  function takeoverPatch(window_state, handback_allowed) {
    const attempts = rawQueue().attempts;
    const flag = handback_allowed ? { handback_allowed: true } : {};
    if (window_state === 'closed') {
      const parked = attempts['att-k1'];
      return {
        attempts: {
          ...attempts,
          'att-k1': {
            ...parked,
            cause_detail: {
              ...parked.cause_detail,
              conversation: {
                launched_at: NOW - HOUR,
                ended_at: NOW - HOUR / 2,
                ended_by: 'takeover',
                refusal: null,
                ...flag
              }
            }
          }
        }
      };
    }
    return {
      interactive_sessions: {
        'K-1:inquiry': {
          bead_id: 'K-1',
          kind: 'inquiry',
          provider: 'claude',
          pane_id: '%9',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'K-1',
          launched_at: NOW - HOUR,
          state: 'live',
          settled_at: null,
          session_id: 'sid-k1',
          attempt_id: 'att-k1',
          turn_state: 'idle',
          turn_state_since: NOW - HOUR / 2,
          last_message: {
            text: '이 대화에서 마무리 · 여기서 끝까지 한다',
            at: NOW - HOUR / 2
          },
          conversation: {
            stop: 'awaiting_user=spec_review',
            processed_message_at: NOW - HOUR / 2,
            result: {
              kind: 'takeover',
              line: '이 대화에서 마무리 · 여기서 끝까지 한다',
              at: NOW - HOUR / 2
            },
            handoff: null,
            ...flag
          }
        }
      }
    };
  }

  const CASES = [
    ['live', true],
    ['live', false],
    ['closed', true],
    ['closed', false]
  ];

  test.each(CASES)(
    'draws the same K-1 card on a %s takeover with handback_allowed %s on both tabs',
    async (window_state, handback_allowed) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        takeoverPatch(
          /** @type {'live'|'closed'} */ (window_state),
          /** @type {boolean} */ (handback_allowed)
        ),
        undefined,
        ['K-1']
      );

      const parts = [worker, monitor].map((mount) =>
        partsOf(/** @type {HTMLElement} */ (cardsByBead(mount).get('K-1')))
      );

      expect(parts[1]).toEqual(parts[0]);
    }
  );

  test.each(CASES)(
    'stands [워커로 이어가기] on a %s takeover only when handback_allowed is %s',
    async (window_state, handback_allowed) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        takeoverPatch(
          /** @type {'live'|'closed'} */ (window_state),
          /** @type {boolean} */ (handback_allowed)
        ),
        undefined,
        ['K-1']
      );

      const present = [worker, monitor].map(
        (mount) =>
          cardsByBead(mount)
            .get('K-1')
            ?.querySelector('.worker-mini__handoff, .rtile__handoff') != null
      );

      expect(present).toEqual([handback_allowed, handback_allowed]);
    }
  );
});

describe('takeover handback on failure and external cards (UI-3713 §3.3)', () => {
  /**
   * One live takeover conversation of `kind` on `bead_id` with the server's
   * handback flag; neither kind carries an attempt.
   *
   * @param {string} bead_id
   * @param {'resolve'|'external_resume'} kind
   * @param {boolean} handback_allowed
   * @returns {Record<string, any>}
   */
  function liveTakeoverPatch(bead_id, kind, handback_allowed) {
    return {
      interactive_sessions: {
        [`${bead_id}:${kind}`]: {
          bead_id,
          kind,
          provider: 'claude',
          pane_id: '%9',
          tmux_session: 'bdui-inquiry',
          tmux_window: bead_id,
          launched_at: NOW - HOUR,
          state: 'live',
          settled_at: null,
          session_id: `sid-${bead_id}`,
          attempt_id: null,
          turn_state: 'idle',
          turn_state_since: NOW - HOUR / 2,
          last_message: {
            text: '이 대화에서 마무리 · 여기서 끝까지 한다',
            at: NOW - HOUR / 2
          },
          conversation: {
            stop:
              kind === 'resolve' ? '실패 정리 중단 · boom' : '외부 작업 완료 w',
            processed_message_at: NOW - HOUR / 2,
            result: {
              kind: 'takeover',
              line: '이 대화에서 마무리 · 여기서 끝까지 한다',
              at: NOW - HOUR / 2
            },
            handoff: null,
            ...(handback_allowed ? { handback_allowed: true } : {})
          }
        }
      }
    };
  }

  const cleanup_retry_hint = '대화 창을 닫으면 [정리 재시도]가 다시 나옵니다.';

  test('shows one cleanup retry hint on each tab during a live failure takeover', async () => {
    const patch = liveTakeoverPatch('W-2', 'resolve', false);

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    expect(
      [worker, monitor].map(
        (mount) =>
          (cardsByBead(mount).get('W-2')?.textContent ?? '').split(
            cleanup_retry_hint
          ).length - 1
      )
    ).toEqual([1, 1]);
  });

  test('clears the cleanup retry hint on both tabs after the window closes', async () => {
    const patch = { interactive_sessions: {} };

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    expect(
      [worker, monitor].map((mount) =>
        cardsByBead(mount).get('W-2')?.textContent?.includes(cleanup_retry_hint)
      )
    ).toEqual([false, false]);
  });

  test('restores cleanup retry on both tabs after the window closes', async () => {
    const patch = { interactive_sessions: {} };

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    expect(
      [worker, monitor].map((mount) =>
        cardsByBead(mount)
          .get('W-2')
          ?.querySelector('.worker-mini__merge')
          ?.textContent?.trim()
      )
    ).toEqual(['정리 재시도', '정리 재시도']);
  });

  test.each([
    ['W-2', 'resolve', true],
    ['W-2', 'resolve', false],
    ['E-1', 'external_resume', true],
    ['E-1', 'external_resume', false]
  ])(
    'stands [워커로 이어가기] on the %s card with a live %s takeover only when handback_allowed is %s',
    async (bead_id, kind, handback_allowed) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        liveTakeoverPatch(
          /** @type {string} */ (bead_id),
          /** @type {'resolve'|'external_resume'} */ (kind),
          /** @type {boolean} */ (handback_allowed)
        )
      );

      const present = [worker, monitor].map(
        (mount) =>
          cardsByBead(mount)
            .get(/** @type {string} */ (bead_id))
            ?.querySelector('.worker-mini__handoff, .rtile__handoff') != null
      );

      expect(present).toEqual([handback_allowed, handback_allowed]);
    }
  );

  test.each([
    ['W-2', 'resolve'],
    ['E-1', 'external_resume']
  ])(
    'draws the same %s card with a live %s takeover marked handback_allowed on both tabs',
    async (bead_id, kind) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        liveTakeoverPatch(
          /** @type {string} */ (bead_id),
          /** @type {'resolve'|'external_resume'} */ (kind),
          true
        )
      );

      const parts = [worker, monitor].map((mount) =>
        partsOf(
          /** @type {HTMLElement} */ (
            cardsByBead(mount).get(/** @type {string} */ (bead_id))
          )
        )
      );

      expect(parts[1]).toEqual(parts[0]);
    }
  );
});

describe('direct session tile finish button parity between the Worker and Monitor tabs (UI-lxxf §3.4)', () => {
  const SESSION_ID = '33333333-4444-4555-8666-777777777777';

  /**
   * Draw both tabs with one direct session Bead whose claude transcript sits
   * in a stubbed home directory, so the `session_ref` reads as local.
   *
   * A contrast Bead `FN-2` with the same `session_ref` and no patch is drawn
   * next to it when `with_contrast` is true.
   *
   * @param {string} metadata_session_ref
   * @param {Record<string, unknown>} [metadata_patch]
   * @param {boolean} [with_contrast]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  async function drawDirectSession(
    metadata_session_ref,
    metadata_patch = {},
    with_contrast = false
  ) {
    const home = path.join(tmp_root, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), {
      recursive: true
    });
    fs.writeFileSync(
      path.join(home, '.claude', 'projects', 'p', `${SESSION_ID}.jsonl`),
      '{"type":"user"}\n'
    );
    vi.stubEnv('HOME', home);
    extra_rows = [
      row('FN-1', {
        status: 'in_progress',
        metadata: {
          route: 'quick_fix',
          session_ref: metadata_session_ref,
          ...metadata_patch
        }
      }),
      ...(with_contrast
        ? [
            row('FN-2', {
              status: 'in_progress',
              metadata: {
                route: 'quick_fix',
                session_ref: metadata_session_ref
              }
            })
          ]
        : [])
    ];
    return drawBothTabs();
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('draws the same enabled finish button in slot 6 of both tabs', async () => {
    const { worker, monitor } = await drawDirectSession(
      `claude:${SESSION_ID}@host`
    );

    const cards = [worker, monitor].map(
      (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get('FN-1'))
    );
    const buttons = cards.map((card) =>
      card.querySelector('.rtile__foot .rtile__finish')
    );

    expect(buttons[0]).not.toBeNull();
    expect(buttons[1]).not.toBeNull();
    expect(buttons[0]?.hasAttribute('disabled')).toBe(false);
    expect(buttons[0]?.textContent?.trim()).toBe('마무리');
    expect(partsOf(cards[1])).toEqual(partsOf(cards[0]));
  });

  test('draws the same disabled 마무리 중 button on both tabs after a send', async () => {
    SESSION_FINISH_SENT.remember(
      WS,
      'FN-1',
      new Date(NOW - 2 * 60_000).toISOString()
    );

    const { worker, monitor } = await drawDirectSession(
      `claude:${SESSION_ID}@host`
    );

    const cards = [worker, monitor].map(
      (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get('FN-1'))
    );
    const buttons = cards.map((card) =>
      card.querySelector('.rtile__foot .rtile__finish')
    );
    expect(buttons[0]?.hasAttribute('disabled')).toBe(true);
    expect(buttons[0]?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '마무리 중 · 2m 00s'
    );
    expect(partsOf(cards[1])).toEqual(partsOf(cards[0]));
  });

  test('draws the finish button only on the tile without an external wait key on both tabs', async () => {
    const { worker, monitor } = await drawDirectSession(
      `claude:${SESSION_ID}@host`,
      { external_wait: 'job-1' },
      true
    );

    const present = [worker, monitor].map((mount) => [
      cardsByBead(mount).get('FN-1')?.querySelector('.rtile__finish') != null,
      cardsByBead(mount).get('FN-2')?.querySelector('.rtile__finish') != null
    ]);

    expect(present).toEqual([
      [false, true],
      [false, true]
    ]);
  });
});

test.each([false, true])(
  'omits manual defer on running and direct session tiles in both tabs (mobile=%s)',
  async (mobile) => {
    vi.stubGlobal('matchMedia', () => ({
      matches: mobile,
      addEventListener() {},
      removeEventListener() {}
    }));
    teardown.push(() => vi.unstubAllGlobals());
    const session_ref = 'claude:current@host';
    extra_rows = [
      row('HW-1', {
        status: 'in_progress',
        metadata: { route: 'quick_fix', session_ref }
      })
    ];
    const owner = { execution_generation: '42', origin_status: 'in_progress' };

    const { worker, monitor } = await drawBothTabs(undefined, {
      human_wait: {
        owners: { 'att-r1': { ...owner, attempt_id: 'att-r1' } },
        sessions: { 'HW-1': { ...owner, session_ref } }
      }
    });

    for (const mount of [worker, monitor]) {
      for (const id of ['R-1', 'HW-1']) {
        const tile = mount.querySelector(`.rtile[data-bead-id="${id}"]`);
        expect(tile).not.toBeNull();
        expect(tile?.textContent).not.toContain('보류로 전환');
      }
    }
  }
);

test.each([
  ['fact', '사실 대기', '배포 로그에 성공 결과가 생길 때'],
  ['response', '응답 대기', '담당 기관 회신 대기']
])(
  'draws a %s wait on both deferred shelves',
  async (wait_kind, badge, reason) => {
    const patch = {
      human_wait: {
        records: {
          'F-1': {
            request_id: 'wait-1',
            stage: 'confirmed',
            wait_kind,
            reason,
            check_date: '2026-09-30',
            check_timezone: 'Asia/Seoul'
          }
        }
      }
    };

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    for (const mount of [worker, monitor]) {
      const card = mount.querySelector(
        '.worker-deferred .worker-card[data-bead-id="F-1"]'
      );
      expect(
        card?.querySelector('.worker-card__wait-kind')?.textContent?.trim()
      ).toBe(badge);
      expect(card?.textContent).toContain(reason);
      expect(card?.textContent).toContain('확인할 때');
      expect(
        card?.querySelector(
          '.worker-card__foot .op-btn[data-human-wait-op="revive"]'
        )
      ).not.toBeNull();
    }
  }
);
