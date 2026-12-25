import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { hubReply } from '../../test/session-hub.js';
import { createQueueStore } from './queue-store.js';
import { manualReviewGate } from './session-review.js';
import {
  SPEC_DRAFT_IDLE_LIMIT_HOURS,
  createSpecAuthoring,
  followupPlacementOf,
  projectDirectPlacement,
  projectSpecAuthoring,
  reserveToolRepair,
  specAuthoringEvidence,
  specAuthoringState,
  specDraftInProgress,
  specDraftLimitAt
} from './spec-authoring.js';
import {
  SPEC_AUTHORING_PANE_MARKER,
  createTmuxLauncher
} from './tmux-launcher.js';

const ROOT = '/tmp/spec-authoring-rig';
const B = 'UI-spec';
const O = 'UI-original';
const BLOCKERS = [{ id: B, rig: null, status: 'open' }];
const HOUR_MS = 3_600_000;
const UPDATED_AT = '2026-11-17T09:41:37Z';
const UPDATED_MS = Date.parse(UPDATED_AT);
const LIMIT_MS = UPDATED_MS + SPEC_DRAFT_IDLE_LIMIT_HOURS * HOUR_MS;
const PLAN_REVIEW = {
  route: 'full_plan',
  plan_path: 'docs/plan.md',
  plan_review: `codex@${'a'.repeat(40)}`,
  plan_review_stats: `r1:b0/m0:APPROVE@${'a'.repeat(40)}`
};
const APPROVED_PLAN = {
  ...PLAN_REVIEW,
  plan_approval: `user@${'b'.repeat(40)}`
};
const FAST_TRACK_PLAN = { ...PLAN_REVIEW, workflow_mode: 'fast_track' };

/** A repository that never chose, on an installation that opens nothing. */
const CLOSED = {
  getConfig: () => ({
    worker_direction_inquiry: { enabled: false, tmux_session: 'inquiry' }
  })
};

function repairFixture() {
  /** @type {Map<string, any>} */
  const issues = new Map();
  const bd = {
    findIssue: async (/** @type {string} */ id) => issues.get(id) || null,
    createIssue: vi.fn(async (/** @type {any} */ input) => {
      issues.set(input.id, { ...input, status: 'open' });
    })
  };
  const io = {
    bdFor: () => bd,
    roots: () => [ROOT],
    prefix: async () => 'UI',
    candidates: async () => [...issues.values()],
    git: async () => ({ code: 0, stdout: 'HEAD:guard.py', stderr: '' })
  };
  const diagnosis = {
    repo: ROOT,
    file: 'guard.py',
    symbol: 'check_edge',
    action: 'bd dep add',
    signal: 'invalid edge',
    reason: '잘못된 방향 판정'
  };
  /**
   * @param {string} id
   * @param {string} [existing]
   */
  const discover = (id, existing) =>
    reserveToolRepair(
      { ...diagnosis, existing },
      { bead_id: id, attempt_id: id + '-1', record: 2, tool: 'shell' },
      () => true,
      io
    );
  return { issues, bd, discover };
}

test('동시 발견과 재시작 뒤 한 수리 초안을 재사용한다', async () => {
  const { discover, bd } = repairFixture();
  const [first, second] = await Promise.all([
    discover('UI-a'),
    discover('UI-b')
  ]);
  const replay = await discover('UI-b');

  expect([second, replay]).toEqual([first, first]);
  expect(bd.createIssue).toHaveBeenCalledTimes(1);
  await expect(discover(first)).rejects.toThrow('자기 의존');
});

test('예약한 수리가 닫히면 같은 결함의 열린 수리를 채택한다', async () => {
  const { issues, bd, discover } = repairFixture();
  const id = await discover('UI-a');
  const closed = issues.get(id);
  closed.status = 'closed';
  issues.set('UI-open', { ...closed, id: 'UI-open', status: 'open' });

  const chosen = await discover('UI-b');

  expect(chosen).toBe('UI-open');
  expect(bd.createIssue).toHaveBeenCalledTimes(1);
});

test.each(['reserved', 'existing'])(
  '닫힌 수리만 있으면 연결할 대상을 반환하지 않는다 (%s)',
  async (source) => {
    const { issues, bd, discover } = repairFixture();
    const id = await discover('UI-a');
    const closed = issues.get(id);
    closed.status = 'closed';
    if (source === 'existing') {
      issues.delete(id);
      issues.set('UI-old', { ...closed, id: 'UI-old' });
    }

    await expect(
      discover('UI-b', source === 'existing' ? 'UI-old' : undefined)
    ).rejects.toThrow();
    expect(bd.createIssue).toHaveBeenCalledTimes(1);
  }
);

/** @type {string} */
let tmp;
/** @type {string|undefined} */
let prior_state;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-authoring-'));
  prior_state = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = tmp;
});

afterEach(() => {
  if (prior_state === undefined) {
    delete process.env.XDG_STATE_HOME;
  } else {
    process.env.XDG_STATE_HOME = prior_state;
  }
  removeTempDir(tmp);
});

/** @param {Record<string, any>} [patch] */
function issue(patch = {}) {
  return {
    id: B,
    status: 'open',
    labels: [],
    metadata: { route: 'spec_backed' },
    ...patch
  };
}

/** @param {Record<string, any>} [patch] */
function judgment(patch = {}) {
  return {
    issue: issue(),
    queue: { queue: [], attempts: {} },
    ready: true,
    root: ROOT,
    blocks: true,
    ...patch
  };
}

/** @param {Record<string, any>} [overrides] */
function fixture(overrides = {}) {
  const store = createQueueStore({ now: () => 1000 });
  store.place(ROOT, {
    bead_id: O,
    expected_revision: store.snapshot(ROOT).revision
  });
  store.recordAdmission(ROOT, {
    bead_id: O,
    reason: 'prerequisite_unmet',
    blockers: BLOCKERS
  });
  /** @type {Record<string, any>} */
  const issues = {
    [B]: issue(),
    [O]: { id: O, notes: 'prerequisite: UI-spec의 설계가 필요함' }
  };
  const launcher = {
    listPanes: vi.fn(async () => ({ ok: true, rows: [] })),
    launch: vi.fn(async (/** @type {any} */ input) => ({
      session: 'launched',
      tmux_session: input.placement === 'user' ? 'personal' : 'inquiry',
      tmux_window: B,
      pane_id: '%1',
      placement: input.placement
    }))
  };
  const notifier = { conversationConfirm: vi.fn(async () => true) };
  const deps = {
    store,
    launcher,
    notifier,
    listRoots: () => [ROOT],
    readIssue: vi.fn(
      async (/** @type {string} */ root, /** @type {string} */ id) =>
        issues[id] || null
    ),
    readReady: vi.fn(async () => true),
    currentRunner: () => 'codex',
    conversationSettings: () => ({ fresh_runtime: 'inherit' }),
    autoLaunchEnabled: () => true,
    getConfig: () => ({
      worker_direction_inquiry: { enabled: true, tmux_session: 'inquiry' }
    }),
    existsSync: () => true,
    now: () => 1000,
    ...overrides
  };
  const create = (/** @type {any} */ patch = {}) =>
    createSpecAuthoring(/** @type {any} */ ({ ...deps, ...patch }));
  return {
    store,
    launcher,
    notifier,
    issues,
    deps,
    create,
    authoring: create()
  };
}

describe('prerequisite spec target judgment', () => {
  test('accepts an open unpublished spec_backed blocker with all four conditions', () => {
    const state = specAuthoringState(judgment());

    expect(state).toBe('spec_needed');
  });

  test.each(
    /** @type {Array<[string, Record<string, any>]>} */ ([
      ['blocks nothing', { blocks: false }],
      ['has no repository', { root: null }],
      [
        'waits for its own prerequisite',
        { issue: issue({ labels: ['spec-after-blocker'] }), ready: false }
      ],
      [
        'has an unreadable ready judgment',
        { issue: issue({ labels: ['spec-after-blocker'] }), ready: null }
      ],
      [
        'has an approved plan pending verification',
        { issue: issue({ metadata: APPROVED_PLAN }) }
      ],
      [
        'has a reviewed fast-track plan pending verification',
        { issue: issue({ metadata: FAST_TRACK_PLAN }) }
      ],
      [
        'has route quick_fix',
        { issue: issue({ metadata: { route: 'quick_fix' } }) }
      ],
      ...['in_progress', 'deferred', 'resolved', 'closed'].map((status) => [
        `has status ${status}`,
        { issue: issue({ status }) }
      ]),
      ['is a proxy gate', { issue: issue({ issue_type: 'gate' }) }],
      ['is deferred', { issue: issue({ defer: 'later' }) }],
      ['is queued', { queue: { queue: [{ bead_id: B }] } }],
      [
        'is running',
        { queue: { attempts: { a: { bead_id: B, status: 'running' } } } }
      ]
    ])
  )('rejects a blocker that %s', (_name, patch) => {
    const state = specAuthoringState(judgment(/** @type {any} */ (patch)));

    expect(state).toBeNull();
  });

  test('excludes a blocker whose spec is published', () => {
    const state = specAuthoringState(
      judgment({
        issue: issue({
          spec_id: 'docs/spec.md',
          metadata: {
            route: 'spec_backed',
            spec_review: `self@${'a'.repeat(40)}`
          }
        })
      })
    );

    expect(state).toBeNull();
  });

  test.each([{}, { route: 'full_plan' }])(
    'projects a blocker with incomplete metadata %j',
    (metadata) => {
      const state = specAuthoringState(
        judgment({ issue: issue({ metadata }) })
      );

      expect(state).toBe('spec_needed');
    }
  );
});

describe('follow-up spec authoring', () => {
  const other = `${ROOT}-other`;
  const start = Date.parse('2026-12-02T00:00:00Z');
  const source = {
    attempt_id: 'UI-origin-attempt',
    bead_id: 'UI-origin',
    started_at: start,
    finished_at: start + 5_000,
    repo: ROOT
  };

  /** @param {Record<string, any>} [patch] */
  function followup(patch = {}) {
    const target = issue({
      created_at: new Date(start).toISOString(),
      ...patch
    });
    const readCandidates = vi.fn(async (/** @type {string} */ root) =>
      root === other ? [target] : []
    );
    const h = fixture({
      listFollowupRoots: () => [ROOT, other],
      readCandidates,
      readSources: vi.fn(async () => ['UI-other-source', source.bead_id])
    });
    h.issues[B] = target;
    return { ...h, readCandidates };
  }

  test.each([start, source.finished_at])(
    'opens at the inclusive interval edge %i in another rig',
    async (created_at) => {
      const h = followup({ created_at: new Date(created_at).toISOString() });

      await h.authoring.observeFollowups(ROOT, source);

      const launch = h.launcher.launch.mock.calls[0][0];
      expect(launch).toMatchObject({
        cwd: other,
        key: B,
        placement: 'inquiry'
      });
      expect(launch.commandArgs[0]).toContain(
        '- 출처 Bead 목록: UI-other-source, UI-origin'
      );
      expect(launch.commandArgs[0]).toContain(
        '- 출처 attempt: UI-origin-attempt'
      );
      expect(launch.commandArgs[0]).toContain(
        `- 출처 보존 워크트리: ${ROOT}/.worktrees/UI-origin`
      );
      expect(launch.commandArgs[0]).toContain('- 열린 경로: 자동');
    }
  );

  test('opens by the choice of the repository that owns the follow-up', async () => {
    const h = followup();
    turn(h, true, other);

    await h.create(CLOSED).observeFollowups(ROOT, source);

    expect(h.launcher.launch).toHaveBeenCalledTimes(1);
  });

  test('stays closed by the choice of the repository that owns the follow-up', async () => {
    const h = followup();
    turn(h, false, other);

    await h.authoring.observeFollowups(ROOT, source);

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(
      h.store.snapshot(other).followup_spec_authoring_launches[B].reason
    ).toBe('disabled');
  });

  test('skips a labeled long wait without a request record', async () => {
    const h = followup({ labels: ['long-wait'] });

    await h.authoring.observeFollowups(ROOT, source);

    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test.each(['accepted', 'rejected'])(
    'skips a fact wait recorded as %s',
    async (stage) => {
      const h = followup();
      const authoring = h.create({
        readHumanWaits: () => [{ bead_id: B, wait_kind: 'fact', stage }]
      });

      await authoring.observeFollowups(ROOT, source);

      expect(h.launcher.launch).not.toHaveBeenCalled();
    }
  );

  test('retains the automatic opening after the follow-up window ends', async () => {
    const h = followup();
    await h.authoring.observeFollowups(ROOT, source);
    h.store.updateInteractiveSession(other, `${B}:spec_authoring`, {
      session_id: 'hub-session',
      session_id_source: 'pane_option'
    });

    h.store.removeInteractiveSession(other, `${B}:spec_authoring`);
    const restarted = createQueueStore();

    expect(
      restarted.snapshot(other).authoring_openings?.['hub-session']
    ).toEqual({
      version: 'authoring-v1',
      session: 'hub-session',
      root: other,
      target: B,
      source: source.bead_id,
      kind: 'followup',
      origin: 'automatic'
    });
  });

  test.each([
    ['before the window', { created_at: new Date(start - 1).toISOString() }],
    [
      'after the window',
      { created_at: new Date(source.finished_at + 1).toISOString() }
    ],
    ['draft', { spec_id: 'spec.md' }],
    ['without a route', { metadata: {} }],
    ['deferred', { defer: 'later' }]
  ])('skips a candidate %s', async (_reason, patch) => {
    const h = followup(patch);

    await h.authoring.observeFollowups(ROOT, source);

    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test('refuses auto and click after the target is queued', async () => {
    const h = followup();
    h.store.place(other, {
      bead_id: B,
      expected_revision: h.store.snapshot(other).revision
    });

    await h.authoring.observeFollowups(ROOT, source);
    const clicked = await h.authoring.launchForClick({
      workspace: other,
      bead_id: B
    });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(clicked).toMatchObject({ launched: false, reason: 'not_target' });
  });

  test('keeps the separate follow-up reservation across a cold load', async () => {
    const h = followup();
    h.store.claimSpecAuthoring(other, B);
    await h.authoring.observeFollowups(ROOT, source);
    const restarted = createQueueStore();

    await h.create({ store: restarted }).observeFollowups(ROOT, source);

    expect(h.launcher.launch).toHaveBeenCalledOnce();
    expect(restarted.snapshot(other).spec_authoring_launches[B].session).toBe(
      'pending'
    );
    expect(
      restarted.snapshot(other).followup_spec_authoring_launches[B].session
    ).toBe('launched');
  });

  test('lets the prerequisite rule handle a qualifying blocker', async () => {
    const h = followup();
    h.readCandidates.mockResolvedValue([h.issues[B]]);
    const authoring = h.create({ listFollowupRoots: () => [] });

    await authoring.observeFollowups(ROOT, source);

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.store.snapshot(ROOT).followup_spec_authoring_launches).toEqual({});
  });

  test('notifies without launching when the switch is off', async () => {
    const h = followup();

    await h.create(CLOSED).observeFollowups(ROOT, source);

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.notifier.conversationConfirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bead_id: B,
        reason: 'disabled',
        followup_spec_authoring: { source_id: source.bead_id }
      })
    );
  });

  test('reports unread rigs and Beads in one notification for the settlement', async () => {
    const h = followup();
    h.readCandidates.mockImplementation(async (root) =>
      root === ROOT ? [h.issues[B]] : /** @type {any} */ (null)
    );

    await h
      .create({ readSources: async () => null })
      .observeFollowups(ROOT, source);

    expect(h.notifier.conversationConfirm).toHaveBeenCalledExactlyOnceWith({
      bead_id: source.bead_id,
      repo: ROOT,
      followup_spec_authoring: {
        source_id: source.bead_id,
        unread: [`${ROOT} · ${B}`, other].sort()
      }
    });
  });

  test('continues settlement observation after one reservation write fails', async () => {
    const h = followup();
    const failed_id = 'UI-failed-reservation';
    const failure = new Error('reservation write failed');
    h.issues[failed_id] = { ...h.issues[B], id: failed_id };
    h.readCandidates.mockImplementation(async (root) =>
      root === other
        ? [h.issues[failed_id], h.issues[B]]
        : /** @type {any} */ (null)
    );
    vi.spyOn(h.store, 'claimSpecAuthoring').mockImplementationOnce(() => {
      throw failure;
    });

    await expect(
      h.authoring.observeFollowups(ROOT, source)
    ).rejects.toMatchObject({ errors: [failure] });

    expect(h.launcher.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: B })
    );
    expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(2);
    expect(h.notifier.conversationConfirm).toHaveBeenCalledWith({
      bead_id: source.bead_id,
      repo: ROOT,
      followup_spec_authoring: {
        source_id: source.bead_id,
        unread: [ROOT]
      }
    });
  });
});

/** @param {Record<string, any>} [patch] */
function draft(patch = {}) {
  return issue({ spec_id: 'docs/spec.md', updated_at: UPDATED_AT, ...patch });
}

describe('spec draft in progress judgment', () => {
  test('holds a draft inside the idle limit', () => {
    const result = specDraftInProgress(draft(), LIMIT_MS - 1);

    expect(result).toBe(true);
  });

  test('releases a draft past the idle limit', () => {
    const result = specDraftInProgress(draft(), LIMIT_MS + 1);

    expect(result).toBe(false);
  });

  test('releases a draft exactly at the idle limit', () => {
    const result = specDraftInProgress(draft(), LIMIT_MS);

    expect(result).toBe(false);
  });

  test('reports the limit instant of a held draft', () => {
    const limit = specDraftLimitAt(draft(), UPDATED_MS);

    expect(limit).toBe(LIMIT_MS);
  });

  test('reports no limit instant once the draft is released', () => {
    const limit = specDraftLimitAt(draft(), LIMIT_MS);

    expect(limit).toBeNull();
  });

  test('ignores a Bead without spec evidence', () => {
    const result = specDraftInProgress(
      issue({ updated_at: UPDATED_AT }),
      UPDATED_MS
    );

    expect(result).toBe(false);
  });

  test('ignores a published spec', () => {
    const result = specDraftInProgress(
      draft({
        metadata: {
          route: 'spec_backed',
          spec_review: `self@${'a'.repeat(40)}`
        }
      }),
      UPDATED_MS
    );

    expect(result).toBe(false);
  });

  test('ignores a draft without updated_at', () => {
    const result = specDraftInProgress(
      draft({ updated_at: undefined }),
      UPDATED_MS
    );

    expect(result).toBe(false);
  });

  test.each(['not a time', '', null, 12345])(
    'ignores a draft whose updated_at is %j',
    (updated_at) => {
      const result = specDraftInProgress(draft({ updated_at }), UPDATED_MS);

      expect(result).toBe(false);
    }
  );

  test('holds a draft updated in the future', () => {
    const result = specDraftInProgress(draft(), UPDATED_MS - HOUR_MS);

    expect(result).toBe(true);
  });
});

describe('automatic prerequisite spec conversations', () => {
  test.each([
    { state: '미분류', metadata: {}, status: 'open', launches: 1 },
    {
      state: '기존 미발행 초안',
      metadata: { route: 'spec_backed' },
      spec_id: 'docs/spec.md',
      status: 'open',
      launches: 1
    },
    {
      state: '설계 대기',
      metadata: { route: 'spec_backed' },
      status: 'open',
      launches: 1
    },
    {
      state: '배치된 간단한 수리',
      metadata: { route: 'quick_fix' },
      status: 'open',
      launches: 0
    },
    {
      state: '진행 중인 수리',
      metadata: {},
      status: 'in_progress',
      launches: 0
    }
  ])(
    '수리 분류에 따라 기존 배치와 설계 질문을 보존한다 ($state)',
    async ({ metadata, status, launches, spec_id }) => {
      const h = fixture({ now: () => LIMIT_MS + 1 });
      h.issues[B] = issue({
        metadata,
        status,
        ...(spec_id ? { spec_id, updated_at: UPDATED_AT } : {})
      });
      if (metadata.route === 'quick_fix') {
        h.store.place(ROOT, {
          bead_id: B,
          expected_revision: h.store.snapshot(ROOT).revision
        });
      }
      h.store.appendAttempt(ROOT, {
        expected_revision: h.store.snapshot(ROOT).revision,
        attempt: {
          attempt_id: 'source',
          bead_id: O,
          repo: ROOT,
          status: 'waiting',
          cause: 'prerequisite_unmet',
          cause_detail: { tool_fix_id: B, blockers: BLOCKERS }
        }
      });
      const before = h.store.snapshot(ROOT);

      await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
      await h.create().observe({ workspace: ROOT, blockers: BLOCKERS });

      expect(h.launcher.launch).toHaveBeenCalledTimes(launches);
      expect(h.store.snapshot(ROOT).attempts).toEqual(before.attempts);
      expect(h.store.snapshot(ROOT).queue).toEqual(before.queue);
    }
  );

  test('deduplicates settlement and dispatch observations, including after restart', async () => {
    const h = fixture();
    h.store.appendAttempt(ROOT, {
      expected_revision: h.store.snapshot(ROOT).revision,
      attempt: {
        attempt_id: 'original-attempt',
        bead_id: O,
        repo: ROOT,
        status: 'waiting',
        cause: 'prerequisite_unmet',
        cause_detail: { blockers: BLOCKERS }
      }
    });

    await Promise.all([
      h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS }),
      h.create().observe({ workspace: ROOT, blockers: BLOCKERS })
    ]);
    const restarted = createQueueStore();
    await h
      .create({ store: restarted })
      .observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledTimes(1);
    expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(1);
    expect(restarted.snapshot(ROOT).spec_authoring_launches[B]).toMatchObject({
      at: 1000,
      session: 'launched'
    });
  });

  test('notifies once without launching when the switch is off', async () => {
    const h = fixture(CLOSED);

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(1);
    expect(h.store.snapshot(ROOT).spec_authoring_launches[B].reason).toBe(
      'disabled'
    );
  });

  test.each([
    { source: 'row', enabled: true },
    { source: 'pane', enabled: true },
    { source: 'row', enabled: false },
    { source: 'pane', enabled: false }
  ])(
    'silently skips a live $source conversation with auto launch $enabled',
    async ({ source, enabled }) => {
      const h = fixture(enabled ? {} : CLOSED);
      if (source === 'row') {
        h.store.recordInteractiveSession(ROOT, {
          bead_id: B,
          kind: 'inquiry',
          provider: 'claude',
          pane_id: '%2',
          tmux_session: 'user',
          tmux_window: B,
          launched_at: 10,
          state: 'live'
        });
      } else {
        h.launcher.listPanes.mockResolvedValue(
          /** @type {any} */ ({
            ok: true,
            rows: [{ key: B, dead: '0' }]
          })
        );
      }

      await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

      expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
      expect(h.store.snapshot(ROOT).conversation_refusals).toEqual({});
      expect(h.launcher.launch).not.toHaveBeenCalled();
      expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    }
  );

  test('launches on a later observation after the live pane disappears', async () => {
    const h = fixture();
    h.launcher.listPanes.mockResolvedValueOnce(
      /** @type {any} */ ({ ok: true, rows: [{ key: B, dead: '0' }] })
    );

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    await h.create().observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledTimes(1);
    expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(1);
    expect(h.store.snapshot(ROOT).spec_authoring_launches[B]).toMatchObject({
      session: 'launched'
    });
  });

  test.each(['mux_unavailable', 'error'])(
    'retains a failed %s launch without an automatic retry',
    async (reason) => {
      const h = fixture();
      if (reason === 'mux_unavailable') {
        h.launcher.listPanes.mockResolvedValue(
          /** @type {any} */ ({ ok: false })
        );
      } else {
        h.launcher.launch.mockRejectedValue(new Error('spawn failed'));
      }

      await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
      await h
        .create({ store: createQueueStore() })
        .observe({ workspace: ROOT, blockers: BLOCKERS });

      expect(h.store.snapshot(ROOT).spec_authoring_launches[B]).toMatchObject({
        session: 'not_launched',
        reason
      });
      expect(h.store.snapshot(ROOT).conversation_refusals[B]).toMatchObject({
        kind: 'spec_authoring',
        reason
      });
      expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(1);
    }
  );

  test('rejudges a failed lookup on the next observation', async () => {
    const h = fixture();
    h.deps.readIssue.mockRejectedValueOnce(new Error('rig unreadable'));

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledTimes(1);
  });

  test.each(['quick_fix', 'unknown', 'published'])(
    'omits launch and notification for %s',
    async (route) => {
      const h = fixture();
      h.issues[B] =
        route === 'published'
          ? issue({
              spec_id: 'spec.md',
              metadata: {
                route: 'spec_backed',
                spec_review: `self@${'b'.repeat(40)}`
              }
            })
          : issue({ metadata: { route } });

      await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

      expect(h.launcher.launch).not.toHaveBeenCalled();
      expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    }
  );

  test.each([
    {},
    { route: '  ', 'route_pin.unjudgeable': 'unset_for_intake' },
    { route: 'full_plan' },
    PLAN_REVIEW,
    { ...FAST_TRACK_PLAN, plan_approval: '' },
    {
      ...APPROVED_PLAN,
      plan_review_stats: `r1:b0/m0:APPROVE@${'c'.repeat(40)}`
    }
  ])(
    'opens a prerequisite with unfinished route metadata %j',
    async (metadata) => {
      const readPlanCompletion = vi.fn();
      const h = fixture({ readPlanCompletion });
      h.issues[B] = issue({ metadata, spec_id: 'spec.md' });

      await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

      expect(h.launcher.launch).toHaveBeenCalledOnce();
      expect(readPlanCompletion).not.toHaveBeenCalled();
    }
  );

  test.each([
    { metadata: { route_pin_unset: 'proxy_gate' } },
    { metadata: { route: 'spec_backed', route_pin_unset: 'route_pin_last' } },
    { metadata: {}, is_gate: true },
    { metadata: { route: 'full_plan' }, issue_type: 'gate' },
    { metadata: {}, labels: ['spec-after-blocker'] },
    { metadata: { route: 'full_plan' }, labels: ['spec-after-blocker'] }
  ])('skips an excluded prerequisite %j', async (patch) => {
    const h = fixture({ readReady: async () => false });
    h.issues[B] = issue(patch);

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
  });

  test.each([
    APPROVED_PLAN,
    FAST_TRACK_PLAN,
    {
      route: 'full_plan',
      workflow_mode: 'fast_track',
      plan_path: PLAN_REVIEW.plan_path,
      plan_review: 'self@abcdef012345'
    },
    { ...APPROVED_PLAN, plan_review: 'self@abcdef012345' }
  ])(
    'keeps a verified registered plan out of authoring %j',
    async (metadata) => {
      const readPlanCompletion = vi.fn(async () => true);
      const h = fixture({ readPlanCompletion });
      h.issues[B] = issue({ metadata });

      await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

      expect(readPlanCompletion).toHaveBeenCalledExactlyOnceWith(
        ROOT,
        h.issues[B]
      );
      expect(h.launcher.launch).not.toHaveBeenCalled();
      expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    }
  );

  test('rechecks an unread plan and opens it once registration is known to be missing', async () => {
    const readPlanCompletion = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(false);
    const onDraftSettled = vi.fn();
    const h = fixture({ readPlanCompletion, onDraftSettled });
    h.issues[B] = issue({ metadata: APPROVED_PLAN });

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
    expect(onDraftSettled).not.toHaveBeenCalled();

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });

  test('opens one conversation for two consumers of the same prerequisite', async () => {
    const h = fixture();
    const second = 'UI-second';
    h.store.place(ROOT, {
      bead_id: second,
      expected_revision: h.store.snapshot(ROOT).revision
    });
    h.store.recordAdmission(ROOT, {
      bead_id: second,
      reason: 'prerequisite_unmet',
      blockers: BLOCKERS
    });
    h.issues[B] = issue({ metadata: {} });

    await h.authoring.observe({
      workspace: ROOT,
      blockers: [...BLOCKERS, ...BLOCKERS]
    });

    expect(h.launcher.launch).toHaveBeenCalledOnce();
    expect(h.notifier.conversationConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        spec_authoring: { originals: [O, second] }
      })
    );
  });

  test('retains the same reservation when a prerequisite gains its route', async () => {
    const h = fixture();
    h.issues[B] = issue({ metadata: {} });
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    expect(h.launcher.launch).toHaveBeenCalledOnce();
    h.issues[B] = issue();

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });

  test('opens an unclassified prerequisite on click after an automatic launch fails', async () => {
    const h = fixture();
    h.issues[B] = issue({ metadata: {} });
    h.launcher.launch.mockRejectedValueOnce(new Error('spawn failed'));
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(h.notifier.conversationConfirm).toHaveBeenCalledOnce();
    expect(result.launched).toBe(true);
    expect(h.launcher.launch.mock.calls[1][0].commandArgs[0]).toContain(
      '- 열린 경로: 클릭'
    );
  });

  test('opens fresh at B root and preserves the original attempt and queue slot', async () => {
    const h = fixture();
    h.store.appendAttempt(ROOT, {
      expected_revision: h.store.snapshot(ROOT).revision,
      attempt: {
        attempt_id: 'kept',
        bead_id: O,
        repo: ROOT,
        status: 'waiting',
        cause: 'prerequisite_unmet',
        session_id: 'original-session',
        cause_detail: { blockers: BLOCKERS }
      }
    });
    const before = h.store.snapshot(ROOT);

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    const after = h.store.snapshot(ROOT);

    expect(after.attempts).toEqual(before.attempts);
    expect(after.queue).toEqual(before.queue);
    expect(after.admission).toEqual(before.admission);
    expect(h.launcher.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        marker: SPEC_AUTHORING_PANE_MARKER,
        key: B,
        cwd: ROOT,
        runner: 'codex',
        placement: 'inquiry',
        commandArgs: [expect.stringContaining(`- 대상 Bead: ${B}`)]
      })
    );
    expect(h.launcher.launch.mock.calls[0][0].commandArgs[0]).toContain(
      `${ROOT}/.worktrees/${O}`
    );
    expect(h.launcher.launch.mock.calls[0][0].commandArgs[0]).toContain(
      '- 열린 경로: 자동'
    );
    expect(after.interactive_sessions[`${B}:spec_authoring`]).toMatchObject({
      mode: 'fresh',
      attempt_id: null,
      conversation: null
    });
  });

  test('opens an unclassified foreign prerequisite at its owning root', async () => {
    const h = fixture();
    h.issues[B] = issue({ metadata: {} });
    const foreign_root = '/tmp/spec-authoring-foreign';
    const blockers = [{ id: B, rig: 'foreign', status: 'open' }];
    h.store.recordAdmission(ROOT, {
      bead_id: O,
      reason: 'prerequisite_unmet',
      blockers
    });
    const resolveForeign = vi.fn(async () => ({
      ok: true,
      owner_root: foreign_root
    }));

    await h.create({ resolveForeign }).observe({ workspace: ROOT, blockers });

    expect(resolveForeign).toHaveBeenCalledWith(B, ROOT);
    expect(h.launcher.launch).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: foreign_root, key: B })
    );
    expect(
      h.store.snapshot(foreign_root).spec_authoring_launches[B]
    ).toBeDefined();
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
  });
});

describe('deferring a draft that is still being written', () => {
  /**
   * @param {Record<string, any>} [overrides]
   * @returns {ReturnType<typeof fixture> & { clock: { now: number }, hooks: { onDraftDeferred: ReturnType<typeof vi.fn>, onDraftSettled: ReturnType<typeof vi.fn> } }}
   */
  function draftFixture(overrides = {}) {
    const clock = { now: UPDATED_MS + 4 * 60_000 };
    const hooks = { onDraftDeferred: vi.fn(), onDraftSettled: vi.fn() };
    const h = fixture({ now: () => clock.now, ...hooks, ...overrides });
    h.issues[B] = draft();
    return { ...h, clock, hooks };
  }

  test('skips every launch side effect for a spec_id written four minutes ago', async () => {
    const h = draftFixture();

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
    expect(h.store.snapshot(ROOT).conversation_refusals).toEqual({});
  });

  test('skips the disabled notification while the draft is in progress', async () => {
    const h = draftFixture(CLOSED);

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
    expect(h.store.snapshot(ROOT).conversation_refusals).toEqual({});
  });

  test('reports the deferral with the limit instant', async () => {
    const h = draftFixture();

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.hooks.onDraftDeferred).toHaveBeenCalledExactlyOnceWith({
      workspace: ROOT,
      root: ROOT,
      blocker: BLOCKERS[0],
      until_ms: LIMIT_MS
    });
    expect(h.hooks.onDraftSettled).not.toHaveBeenCalled();
  });

  test('opens once after the idle limit and not on a third observation', async () => {
    const h = draftFixture();

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    h.clock.now = LIMIT_MS;
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledTimes(1);
    expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(1);
    expect(h.store.snapshot(ROOT).spec_authoring_launches[B]).toMatchObject({
      session: 'launched'
    });
  });

  test('releases the wake-up when the draft is no longer deferred', async () => {
    const h = draftFixture();
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    h.clock.now = LIMIT_MS;
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.hooks.onDraftSettled).toHaveBeenCalledWith({
      root: ROOT,
      bead_id: B
    });
  });

  test('keeps the wake-up when the prerequisite read fails', async () => {
    const h = draftFixture();
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    delete h.issues[B];

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.hooks.onDraftSettled).not.toHaveBeenCalled();
  });

  test('releases the wake-up once a review receipt lands', async () => {
    const h = draftFixture();
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    h.issues[B] = draft({
      metadata: {
        route: 'spec_backed',
        spec_review: `self@${'c'.repeat(40)}`
      }
    });

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.hooks.onDraftSettled).toHaveBeenCalledExactlyOnceWith({
      root: ROOT,
      bead_id: B
    });
  });

  test('does nothing after a review receipt lands during the deferral', async () => {
    const h = draftFixture();
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    h.issues[B] = draft({
      metadata: {
        route: 'spec_backed',
        spec_review: `self@${'c'.repeat(40)}`
      }
    });
    h.clock.now = LIMIT_MS;

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
  });

  test('opens at once for a Bead without spec evidence', async () => {
    const h = draftFixture();
    h.issues[B] = issue({
      metadata: {},
      created_at: UPDATED_AT,
      updated_at: UPDATED_AT
    });

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledTimes(1);
    expect(h.hooks.onDraftDeferred).not.toHaveBeenCalled();
  });

  test('defers a plan draft until its 24-hour idle limit', async () => {
    const h = draftFixture();
    h.issues[B] = issue({ metadata: PLAN_REVIEW, updated_at: UPDATED_AT });

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.hooks.onDraftDeferred).toHaveBeenCalledWith(
      expect.objectContaining({ until_ms: LIMIT_MS })
    );
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();

    h.clock.now = LIMIT_MS;
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });

  test('opens at once for a draft whose updated_at is unreadable', async () => {
    const h = draftFixture();
    h.issues[B] = draft({ updated_at: 'garbled' });

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledTimes(1);
    expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(1);
  });

  test('notifies only for an unreadable draft while the switch is off', async () => {
    const h = draftFixture(CLOSED);
    h.issues[B] = draft({ updated_at: 'garbled' });

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.notifier.conversationConfirm).toHaveBeenCalledTimes(1);
  });
});

describe('spec conversation clicks', () => {
  test('prechecks the configured runner without opening a pane or recording a queue event', async () => {
    const h = fixture({
      conversationSettings: () => ({ fresh_runtime: 'codex' })
    });
    const snapshot = structuredClone(h.store.snapshot(ROOT));
    const review = manualReviewGate(
      { bead_id: B, precheck: true, expected_revision: 1 },
      ROOT,
      'spec',
      () => 1,
      async () => ({ ok: true })
    );

    await expect(
      h.authoring.launchForClick({ workspace: ROOT, bead_id: B, review })
    ).rejects.toMatchObject({
      payload: {
        review_target: { runtime: 'codex', mode: 'fresh' },
        review_stages: { spec: '', plan: '' }
      }
    });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.store.snapshot(ROOT)).toEqual(snapshot);
  });
  test('opens a draft that is still in progress', async () => {
    const h = fixture({ now: () => UPDATED_MS + 4 * 60_000 });
    h.issues[B] = draft();

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result.launched).toBe(true);
  });

  test('opens without an attempt while the automatic switch is off', async () => {
    const h = fixture(CLOSED);

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result.launched).toBe(true);
    expect(h.launcher.launch).toHaveBeenCalledWith(
      expect.objectContaining({ placement: 'user' })
    );
    expect(h.launcher.launch.mock.calls[0][0].commandArgs[0]).toContain(
      '- 열린 경로: 클릭'
    );
    expect(h.store.snapshot(ROOT).spec_authoring_launches).toEqual({});
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
  });

  test('notes the click on the record of an opening the switch refused', async () => {
    const h = fixture(CLOSED);
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result.launched).toBe(true);
    expect(h.store.snapshot(ROOT).spec_authoring_launches[B]).toEqual({
      at: 1000,
      session: 'not_launched',
      reason: 'disabled',
      clicked_at: 1000
    });
  });

  test('leaves the record alone when the click opens nothing', async () => {
    const h = fixture(CLOSED);
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    h.launcher.launch.mockRejectedValueOnce(new Error('spawn failed'));

    await h.authoring.launchForClick({ workspace: ROOT, bead_id: B });

    expect(
      h.store.snapshot(ROOT).spec_authoring_launches[B]
    ).not.toHaveProperty('clicked_at');
  });

  test('refuses a click whose window an automatic opening filled during its review check', async () => {
    const h = fixture();
    const review = vi.fn(async () => {
      await h.create().observe({ workspace: ROOT, blockers: BLOCKERS });
      return {};
    });

    await expect(
      h.authoring.launchForClick({ workspace: ROOT, bead_id: B, review })
    ).rejects.toMatchObject({
      payload: { launched: false, reason: 'live_conversation' }
    });
    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });

  test('refuses a live conversation of another kind on B', async () => {
    const h = fixture();
    h.store.recordInteractiveSession(ROOT, {
      bead_id: B,
      kind: 'inquiry',
      provider: 'claude',
      pane_id: '%2',
      tmux_session: 'user',
      tmux_window: B,
      launched_at: 10,
      state: 'live'
    });

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result).toMatchObject({
      launched: false,
      reason: 'live_conversation'
    });
    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test('refuses a non-target Bead', async () => {
    const h = fixture();
    h.issues[B].metadata.route = 'quick_fix';

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result).toMatchObject({ launched: false, reason: 'not_target' });
    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test('refuses a blocker whose spec is published', async () => {
    const h = fixture();
    h.issues[B] = issue({
      spec_id: 'spec.md',
      metadata: { route: 'spec_backed', spec_review: `self@${'f'.repeat(40)}` }
    });

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result).toMatchObject({ launched: false, reason: 'not_target' });
  });

  test('refuses unknown_runner instead of launching claude for an unregistered inherited runner', async () => {
    const h = fixture({ currentRunner: () => 'gemini' });

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result).toMatchObject({ launched: false, reason: 'unknown_runner' });
    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test('refuses unknown_runner when the wired resolver yields no runner', async () => {
    const h = fixture({ currentRunner: () => null });

    const result = await h.authoring.launchForClick({
      workspace: ROOT,
      bead_id: B
    });

    expect(result).toMatchObject({ launched: false, reason: 'unknown_runner' });
    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test('launches the fixed conversation runtime when the resolver yields no runner', async () => {
    const h = fixture({
      currentRunner: () => null,
      conversationSettings: () => ({ fresh_runtime: 'codex' })
    });

    await h.authoring.launchForClick({ workspace: ROOT, bead_id: B });

    expect(h.launcher.launch).toHaveBeenCalledWith(
      expect.objectContaining({ runner: 'codex' })
    );
  });

  test('launches agy for an inherited agy runner with the entry as its first input', async () => {
    const h = fixture({ currentRunner: () => 'agy' });

    await h.authoring.launchForClick({ workspace: ROOT, bead_id: B });

    const input = h.launcher.launch.mock.calls[0]?.[0];
    expect(input.runner).toBe('agy');
    expect(input.commandArgs).toEqual([
      '-i',
      expect.stringContaining(`- 대상 Bead: ${B}`)
    ]);
    expect(
      h.store.snapshot(ROOT).interactive_sessions[`${B}:spec_authoring`]
    ).toMatchObject({
      provider: 'agy',
      session_id: null,
      session_id_source: null
    });
  });

  test('launches the fixed agy conversation runtime', async () => {
    const h = fixture({
      currentRunner: () => 'claude',
      conversationSettings: () => ({ fresh_runtime: 'agy' })
    });

    await h.authoring.launchForClick({ workspace: ROOT, bead_id: B });

    expect(h.launcher.launch).toHaveBeenCalledWith(
      expect.objectContaining({ runner: 'agy' })
    );
  });

  test('launches claude for an inherited claude runner', async () => {
    const h = fixture({ currentRunner: () => 'claude' });

    await h.authoring.launchForClick({ workspace: ROOT, bead_id: B });

    expect(h.launcher.launch).toHaveBeenCalledWith(
      expect.objectContaining({ runner: 'claude' })
    );
  });
});

/**
 * Take the original out of the queue, so that it waits for nothing.
 *
 * @param {any} h
 */
function endWait(h) {
  h.store.remove(ROOT, {
    bead_id: O,
    expected_revision: h.store.snapshot(ROOT).revision
  });
}

/**
 * @param {ReturnType<typeof fixture>} h
 * @param {boolean} enabled
 * @param {string} [root]
 */
function turn(h, enabled, root = ROOT) {
  h.store.setSpecAuthoringAutoOpen(root, {
    expected_revision: h.store.snapshot(root).revision,
    enabled
  });
}

describe('the switch of one repository', () => {
  const foreign = '/tmp/spec-authoring-foreign';
  const FOREIGN_BLOCKERS = [{ id: B, rig: 'foreign', status: 'open' }];

  /** A queued original of ROOT that waits for a prerequisite of `foreign`. */
  function foreignFixture() {
    const h = fixture({
      resolveForeign: async () => ({ ok: true, owner_root: foreign })
    });
    h.store.recordAdmission(ROOT, {
      bead_id: O,
      reason: 'prerequisite_unmet',
      blockers: FOREIGN_BLOCKERS
    });
    return h;
  }

  test('opens while the conversation switch is off', async () => {
    const h = fixture({ ...CLOSED, autoLaunchEnabled: () => false });
    turn(h, true);

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });

  test('keeps the window closed while the conversation switch is on', async () => {
    const h = fixture({ autoLaunchEnabled: () => true });
    turn(h, false);

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test('ignores a conversation switch that is off when it was never set', async () => {
    const h = fixture({ autoLaunchEnabled: () => false });

    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });

  test('leaves a prerequisite of another repository to that repository', async () => {
    const h = foreignFixture();
    turn(h, true);
    turn(h, false, foreign);

    await h.authoring.observe({ workspace: ROOT, blockers: FOREIGN_BLOCKERS });

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(h.store.snapshot(foreign).spec_authoring_launches[B].reason).toBe(
      'disabled'
    );
  });

  test('opens a prerequisite of another repository that is on', async () => {
    const h = foreignFixture();
    turn(h, false);
    turn(h, true, foreign);

    await h.authoring.observe({ workspace: ROOT, blockers: FOREIGN_BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: foreign, key: B })
    );
  });
});

describe('the repair of a tool failure', () => {
  const FIX = 'UI-fix';
  const BOTH = [{ id: FIX, rig: null, status: 'open' }, ...BLOCKERS];

  /** An original that waits for its own repair and for an ordinary issue. */
  function repairing(overrides = {}) {
    const h = fixture(overrides);
    h.store.appendAttempt(ROOT, {
      expected_revision: h.store.snapshot(ROOT).revision,
      attempt: {
        attempt_id: 'broken',
        bead_id: O,
        repo: ROOT,
        status: 'waiting',
        cause: 'prerequisite_unmet',
        cause_detail: { tool_fix_id: FIX, blockers: BOTH }
      }
    });
    h.store.recordAdmission(ROOT, {
      bead_id: O,
      reason: 'prerequisite_unmet',
      blockers: BOTH
    });
    h.issues[FIX] = issue({ id: FIX, metadata: {} });
    return h;
  }

  /** @param {ReturnType<typeof fixture>} h */
  const opened = (h) =>
    h.launcher.launch.mock.calls.map(([input]) => input.key);

  test('opens by the conversation switch while the repository is off', async () => {
    const h = repairing({ autoLaunchEnabled: () => true });
    turn(h, false);

    await h.authoring.observe({ workspace: ROOT, blockers: BOTH });

    expect(opened(h)).toEqual([FIX]);
  });

  test('stays closed with the conversation switch while the repository is on', async () => {
    const h = repairing({ autoLaunchEnabled: () => false });
    turn(h, true);

    await h.authoring.observe({ workspace: ROOT, blockers: BOTH });

    expect(opened(h)).toEqual([B]);
  });

  test('keeps the exception while another original waits for the same issue', async () => {
    const h = repairing({ autoLaunchEnabled: () => true });
    h.store.place(ROOT, {
      bead_id: 'UI-second',
      expected_revision: h.store.snapshot(ROOT).revision
    });
    h.store.recordAdmission(ROOT, {
      bead_id: 'UI-second',
      reason: 'prerequisite_unmet',
      blockers: [BOTH[0]]
    });
    turn(h, false);

    await h.authoring.observe({ workspace: ROOT, blockers: [BOTH[0]] });

    expect(opened(h)).toEqual([FIX]);
  });

  test('stays closed when the repository switch comes back on', async () => {
    const h = repairing({ autoLaunchEnabled: () => false });
    turn(h, false);
    await h.authoring.observe({ workspace: ROOT, blockers: BOTH });
    turn(h, true);

    await h.create({ autoLaunchEnabled: () => true }).reopenDisabled(ROOT);

    expect(opened(h)).toEqual([B]);
  });
});

describe('turning the switch back on', () => {
  /** B was seen while the switch was off, and the switch is on again. */
  async function leftClosed(overrides = {}) {
    const h = fixture(overrides);
    turn(h, false);
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
    turn(h, true);
    h.notifier.conversationConfirm.mockClear();
    return h;
  }

  /** @param {ReturnType<typeof fixture>} h */
  const record = (h) => h.store.snapshot(ROOT).spec_authoring_launches[B];

  test('opens a prerequisite it had kept closed', async () => {
    const h = await leftClosed();

    await h.authoring.reopenDisabled(ROOT);

    expect(h.launcher.launch).toHaveBeenCalledOnce();
    expect(record(h)).toMatchObject({ session: 'launched', reason: null });
  });

  test('opens one window for overlapping sweeps, an observation and a restart', async () => {
    const h = await leftClosed();

    await Promise.all([
      h.authoring.reopenDisabled(ROOT),
      h.create().reopenDisabled(ROOT),
      h.create().observe({ workspace: ROOT, blockers: BLOCKERS })
    ]);
    const restarted = h.create({ store: createQueueStore() });
    await restarted.reopenDisabled(ROOT);
    await restarted.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.launcher.launch).toHaveBeenCalledOnce();
    expect(h.notifier.conversationConfirm).toHaveBeenCalledOnce();
  });

  test('changes nothing while the switch is still off', async () => {
    const h = await leftClosed();
    turn(h, false);
    const before = record(h);

    await h.authoring.reopenDisabled(ROOT);

    expect(record(h)).toEqual(before);
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
  });

  test.each(
    /** @type {Array<[string, (h: any) => Promise<void>|void]>} */ ([
      [
        'closed since',
        (h) => {
          h.issues[B] = issue({ status: 'closed' });
        }
      ],
      [
        'blocking nothing any more',
        (h) => {
          h.store.remove(ROOT, {
            bead_id: O,
            expected_revision: h.store.snapshot(ROOT).revision
          });
        }
      ],
      [
        'opened from the card before',
        async (h) => {
          await h.authoring.launchForClick({ workspace: ROOT, bead_id: B });
          h.store.removeInteractiveSession(ROOT, `${B}:spec_authoring`);
          h.launcher.launch.mockClear();
        }
      ],
      [
        'talked about in a live window',
        (h) => {
          h.launcher.listPanes.mockResolvedValue({
            ok: true,
            rows: [{ key: B, dead: '0' }]
          });
        }
      ]
    ])
  )('leaves a prerequisite %s closed', async (_name, change) => {
    const h = await leftClosed();
    await change(h);

    await h.authoring.reopenDisabled(ROOT);

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(record(h).reason).toBe('disabled');
  });

  test.each([
    ['pending', { session: 'pending', reason: null }],
    ['failed', { session: 'not_launched', reason: 'mux_unavailable' }],
    ['of unknown outcome', { session: 'unconfirmed', reason: null }]
  ])('leaves an opening %s alone', async (_name, outcome) => {
    const h = fixture();
    h.store.claimSpecAuthoring(ROOT, B);
    h.store.finishSpecAuthoring(ROOT, B, outcome);

    await h.authoring.reopenDisabled(ROOT);

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(record(h)).toMatchObject(outcome);
  });

  test('leaves a follow-up to its card button', async () => {
    const h = fixture();
    h.store.remove(ROOT, {
      bead_id: O,
      expected_revision: h.store.snapshot(ROOT).revision
    });
    h.store.claimSpecAuthoring(ROOT, B, true);
    h.store.finishSpecAuthoring(
      ROOT,
      B,
      { session: 'not_launched', reason: 'disabled' },
      true
    );

    await h.authoring.reopenDisabled(ROOT);

    expect(h.launcher.launch).not.toHaveBeenCalled();
  });

  test('leaves an unread prerequisite to the next observation', async () => {
    const h = await leftClosed();
    h.deps.readIssue.mockRejectedValueOnce(new Error('rig unreadable'));

    await h.authoring.reopenDisabled(ROOT);
    const unread = record(h);
    await h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(unread.reason).toBe('disabled');
    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });

  test('keeps the record when the last wait ends while the windows are listed', async () => {
    const h = await leftClosed();
    h.launcher.listPanes.mockImplementation(async () => {
      endWait(h);
      return { ok: true, rows: [] };
    });

    await h.authoring.reopenDisabled(ROOT);

    expect(h.launcher.launch).not.toHaveBeenCalled();
    expect(record(h).reason).toBe('disabled');
  });

  test('keeps the record while the window list cannot be read', async () => {
    const h = await leftClosed();
    h.launcher.listPanes.mockResolvedValue(/** @type {any} */ ({ ok: false }));

    await h.authoring.reopenDisabled(ROOT);

    expect(record(h).reason).toBe('disabled');
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
  });

  test('waits for a draft someone is writing and opens it once afterwards', async () => {
    const clock = { now: UPDATED_MS + 60_000 };
    const onDraftDeferred = vi.fn();
    const h = await leftClosed({ now: () => clock.now, onDraftDeferred });
    h.issues[B] = draft();

    await h.authoring.reopenDisabled(ROOT);
    const during = h.launcher.launch.mock.calls.length;
    clock.now = LIMIT_MS;
    const [{ workspace, blocker }] = onDraftDeferred.mock.calls[0];
    await h.authoring.observe({ workspace, blockers: [blocker] });
    await h.authoring.observe({ workspace, blockers: [blocker] });

    expect(during).toBe(0);
    expect(h.launcher.launch).toHaveBeenCalledOnce();
  });
});

describe('a small prerequisite nobody queued', () => {
  /** @param {Record<string, any>} [overrides] */
  function unplaced(overrides = {}) {
    const readFollowupPlacement = vi.fn(
      /** @returns {Promise<boolean|null>} */ async () => false
    );
    const h = fixture({ readFollowupPlacement, ...overrides });
    h.issues[B] = issue({ metadata: { route: 'quick_fix' } });
    return { ...h, readFollowupPlacement };
  }

  /** @param {any} h */
  const observe = (h) =>
    h.authoring.observe({ workspace: ROOT, blockers: BLOCKERS });
  /** @param {any} h */
  const notices = (h) => h.store.snapshot(ROOT).direct_placement_notices;

  test('is reported once with what it blocks', async () => {
    const h = unplaced();

    await observe(h);
    await observe(h);
    await h
      .create({ store: createQueueStore() })
      .observe({ workspace: ROOT, blockers: BLOCKERS });

    expect(h.notifier.conversationConfirm).toHaveBeenCalledExactlyOnceWith({
      bead_id: B,
      repo: ROOT,
      direct_placement: { originals: [O] }
    });
    expect(notices(h)).toEqual({ [B]: { at: 1000 } });
  });

  test('is reported once for two originals observed together', async () => {
    const h = unplaced();

    await Promise.all([observe(h), observe(h)]);

    expect(h.notifier.conversationConfirm).toHaveBeenCalledOnce();
  });

  test('is not reported again when the first notice failed', async () => {
    const h = unplaced();
    h.notifier.conversationConfirm.mockRejectedValueOnce(new Error('lost'));

    await observe(h);
    await observe(h);

    expect(h.notifier.conversationConfirm).toHaveBeenCalledOnce();
  });

  test.each([
    ['on', async () => true],
    ['unread', async () => null],
    [
      'failing',
      async () => {
        throw new Error('bd is down');
      }
    ]
  ])(
    'leaves no notice while the setting is %s',
    async (_name, readFollowupPlacement) => {
      const h = unplaced({ readFollowupPlacement });

      await observe(h);

      expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
      expect(notices(h)).toEqual({});
    }
  );

  test('is reported once the setting can be read', async () => {
    const h = unplaced();
    h.readFollowupPlacement.mockResolvedValueOnce(null);

    await observe(h);
    await observe(h);

    expect(h.notifier.conversationConfirm).toHaveBeenCalledOnce();
  });

  test.each(
    /** @type {Array<[string, (h: any) => void]>} */ ([
      [
        'is spec_backed',
        (h) => {
          h.issues[B] = issue({
            spec_id: 'spec.md',
            metadata: {
              route: 'spec_backed',
              spec_review: `self@${'b'.repeat(40)}`
            }
          });
        }
      ],
      [
        'is deferred',
        (h) => {
          h.issues[B].defer = 'later';
        }
      ],
      [
        'is a gate',
        (h) => {
          h.issues[B].issue_type = 'gate';
        }
      ],
      [
        'waits for a person',
        (h) => {
          h.issues[B].metadata.awaiting_user = 'choice';
        }
      ],
      [
        'is closed',
        (h) => {
          h.issues[B].status = 'closed';
        }
      ],
      [
        'is queued',
        (h) => {
          h.store.place(ROOT, {
            bead_id: B,
            expected_revision: h.store.snapshot(ROOT).revision
          });
        }
      ],
      [
        'is running',
        (h) => {
          h.store.appendAttempt(ROOT, {
            expected_revision: h.store.snapshot(ROOT).revision,
            attempt: { attempt_id: 'run', bead_id: B, status: 'running' }
          });
        }
      ],
      [
        'has a live window',
        (h) => {
          h.launcher.listPanes.mockResolvedValue({
            ok: true,
            rows: [{ key: B, dead: '0' }]
          });
        }
      ],
      [
        'blocks nothing any more',
        (h) => {
          h.store.remove(ROOT, {
            bead_id: O,
            expected_revision: h.store.snapshot(ROOT).revision
          });
        }
      ]
    ])
  )('is left alone when it %s', async (_name, change) => {
    const h = unplaced();
    change(h);

    await observe(h);

    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
    expect(notices(h)).toEqual({});
  });

  test.each(['pr_wait', 'followup_requests'])(
    'is left alone while its %s record stands',
    async (field) => {
      const h = unplaced();
      const real = h.store.snapshot(ROOT);
      const held = {
        ...real,
        ...(field === 'pr_wait'
          ? { pr_wait: [{ bead_id: B, added_at: 1 }] }
          : { followup_requests: { [B]: { bead_id: B, state: 'pending' } } })
      };
      const claimDirectPlacementNotice = vi.fn();
      const authoring = h.create({
        store: {
          ...h.store,
          snapshot: () => held,
          claimDirectPlacementNotice
        }
      });

      await authoring.observe({ workspace: ROOT, blockers: BLOCKERS });

      expect(claimDirectPlacementNotice).not.toHaveBeenCalled();
    }
  );

  test('keeps its notice for a later wait when this one ends during the reads', async () => {
    const h = unplaced();
    h.readFollowupPlacement.mockImplementationOnce(async () => {
      endWait(h);
      return false;
    });

    await observe(h);

    expect(notices(h)).toEqual({});
    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
  });

  test('names only the work that still waits', async () => {
    const h = unplaced();
    h.store.place(ROOT, {
      bead_id: 'UI-other-original',
      expected_revision: h.store.snapshot(ROOT).revision
    });
    h.store.recordAdmission(ROOT, {
      bead_id: 'UI-other-original',
      reason: 'prerequisite_unmet',
      blockers: BLOCKERS
    });
    h.readFollowupPlacement.mockImplementationOnce(async () => {
      endWait(h);
      return false;
    });

    await observe(h);

    expect(h.notifier.conversationConfirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        direct_placement: { originals: ['UI-other-original'] }
      })
    );
  });

  test('is left alone when a placement is accepted during the reads', async () => {
    const h = unplaced();
    h.readFollowupPlacement.mockImplementation(async () => {
      h.store.place(ROOT, {
        bead_id: B,
        expected_revision: h.store.snapshot(ROOT).revision
      });
      return false;
    });

    await observe(h);

    expect(h.notifier.conversationConfirm).not.toHaveBeenCalled();
  });

  test('asks the repository that owns it', async () => {
    const owner = '/tmp/spec-authoring-owner';
    const blockers = [{ id: B, rig: 'owner', status: 'open' }];
    const h = unplaced({
      resolveForeign: async () => ({ ok: true, owner_root: owner })
    });
    h.store.recordAdmission(ROOT, {
      bead_id: O,
      reason: 'prerequisite_unmet',
      blockers
    });

    await h.authoring.observe({ workspace: ROOT, blockers });

    expect(h.readFollowupPlacement).toHaveBeenCalledWith(owner);
    expect(
      Object.keys(h.store.snapshot(owner).direct_placement_notices)
    ).toEqual([B]);
    expect(notices(h)).toEqual({});
  });
});

describe('what a repository says about queueing small follow-ups', () => {
  test.each(
    /** @type {Array<[string, any, boolean|null]>} */ ([
      [
        'off',
        { ok: true, found: true, value: { followup_auto_placement: false } },
        false
      ],
      [
        'on',
        { ok: true, found: true, value: { followup_auto_placement: true } },
        true
      ],
      ['on when absent', { ok: true, found: false, value: undefined }, true],
      [
        'on for a value that is no boolean',
        { ok: true, found: true, value: { followup_auto_placement: 'false' } },
        true
      ],
      ['nothing when the read fails', { ok: false, error: 'busy' }, null],
      [
        'nothing for a record that is no JSON object',
        { ok: true, found: true, warning: 'kv_value_unparsable' },
        null
      ],
      ['nothing without a reader', undefined, null]
    ])
  )('reads %s', (_name, read, expected) => {
    const answer = followupPlacementOf(read);

    expect(answer).toBe(expected);
  });
});

describe('the list an original keeps while it waits in its window', () => {
  const kept = {
    attempt_id: 'kept',
    bead_id: O,
    repo: ROOT,
    status: 'running',
    started_at: 1,
    continuity: {
      phase: 'waiting',
      slot: false,
      wait: 'prerequisite',
      stop_id: 'stop-1'
    },
    prerequisite_wait: { stop_id: 'stop-1', blockers: BLOCKERS }
  };

  /** @param {Record<string, any>} [patch] */
  const evidence = (patch = {}) =>
    specAuthoringEvidence(ROOT, {
      queue: [],
      attempts: { kept: { ...kept, ...patch } }
    });

  test('names the prerequisites with the attempt that waits', () => {
    const found = evidence();

    expect(found).toEqual([
      { workspace: ROOT, bead_id: O, blockers: BLOCKERS, attempt: kept }
    ]);
  });

  test.each(
    /** @type {Array<[string, Record<string, any>]>} */ ([
      ['works again', { continuity: { phase: 'work', slot: true } }],
      ['is paused', { continuity: { ...kept.continuity, phase: 'paused' } }],
      [
        'waits for something else',
        { continuity: { ...kept.continuity, wait: 'authority' } }
      ],
      [
        'waits at another stop',
        { continuity: { ...kept.continuity, stop_id: 'stop-2' } }
      ],
      ['has ended', { status: 'done' }],
      ['was withdrawn', { withdrawn: { at: 1, from_status: 'running' } }]
    ])
  )('counts for nothing once the window %s', (_name, patch) => {
    const found = evidence(patch);

    expect(found).toEqual([]);
  });

  test('leaves the attempt before the latest one out', () => {
    const queue = {
      queue: [],
      attempts: {
        kept,
        next: {
          attempt_id: 'next',
          bead_id: O,
          status: 'running',
          started_at: 2
        }
      }
    };

    const found = specAuthoringEvidence(ROOT, queue);

    expect(found).toEqual([]);
  });
});

describe('spec card projections', () => {
  /** @param {ReturnType<typeof fixture>} h */
  const projected = (h, target = issue({ metadata: { route: 'quick_fix' } })) =>
    projectDirectPlacement({
      workspace: ROOT,
      roots: [ROOT],
      snapshot: () => h.store.snapshot(ROOT),
      issue: () => target,
      owner: () => ROOT
    });

  test('shows a reported prerequisite on its card and on the original', () => {
    const h = fixture();
    h.store.claimDirectPlacementNotice(ROOT, B);

    const projection = projected(h);

    const entry = {
      bead_id: B,
      root_dir: ROOT,
      originals: [{ bead_id: O, root_dir: ROOT }]
    };
    expect(projection).toEqual({ [B]: [entry], [O]: [entry] });
  });

  test('shows nothing that was never reported', () => {
    const h = fixture();

    const projection = projected(h);

    expect(projection).toEqual({});
  });

  test('drops the mark once the prerequisite is queued', () => {
    const h = fixture();
    h.store.claimDirectPlacementNotice(ROOT, B);
    h.store.place(ROOT, {
      bead_id: B,
      expected_revision: h.store.snapshot(ROOT).revision
    });

    const projection = projected(h);

    expect(projection).toEqual({});
  });

  test('drops the mark once the prerequisite closes', () => {
    const h = fixture();
    h.store.claimDirectPlacementNotice(ROOT, B);

    const projection = projected(
      h,
      issue({ status: 'closed', metadata: { route: 'quick_fix' } })
    );

    expect(projection).toEqual({});
  });

  test('names each original of another repository on the prerequisite', () => {
    const h = fixture();
    const second = '/tmp/spec-authoring-second';
    h.store.place(second, {
      bead_id: 'SE-one',
      expected_revision: h.store.snapshot(second).revision
    });
    h.store.recordAdmission(second, {
      bead_id: 'SE-one',
      reason: 'prerequisite_unmet',
      blockers: [{ id: B, rig: 'UI', status: 'open' }]
    });
    h.store.claimDirectPlacementNotice(ROOT, B);

    const projection = projectDirectPlacement({
      workspace: ROOT,
      roots: [ROOT, second],
      snapshot: (root) => h.store.snapshot(root),
      issue: () => issue({ metadata: { route: 'quick_fix' } }),
      owner: () => ROOT
    });

    expect(Object.keys(projection).sort()).toEqual([B, O].sort());
    expect(projection[B][0].originals).toEqual([
      { bead_id: O, root_dir: ROOT },
      { bead_id: 'SE-one', root_dir: second }
    ]);
  });

  test('projects spec_needed on B and the queued original', () => {
    const h = fixture();

    const projection = projectSpecAuthoring({
      workspace: ROOT,
      roots: [ROOT],
      snapshot: () => h.store.snapshot(ROOT),
      issue: () => issue(),
      ready: () => true,
      owner: () => ROOT
    });

    expect(projection[B]).toMatchObject([
      { bead_id: B, root_dir: ROOT, state: 'spec_needed' }
    ]);
    expect(projection[O]).toEqual(projection[B]);
  });
});

test('opens spec authoring without conversation result environment variables', async () => {
  const runSessionHub = vi.fn(async (/** @type {string[]} */ args) => {
    switch (args[0]) {
      case 'windows':
        return hubReply({ windows: [] });
      case 'find':
        return hubReply({ found: false });
      case 'alive':
        return hubReply({ alive: 'alive' });
      case 'open':
        return hubReply({
          status: 'launched',
          tmux_session: 'inquiry',
          pane: '%7'
        });
      default:
        return hubReply({ focused: true });
    }
  });
  const launcher = createTmuxLauncher({
    runSessionHub,
    resolveRunner: () => '/usr/bin/true'
  });
  const env = fixture({ launcher, currentRunner: () => 'claude' });

  await env.authoring.launchForClick({ workspace: ROOT, bead_id: B });

  const open = runSessionHub.mock.calls.find(
    ([args]) => args[0] === 'open'
  )?.[0];
  expect(open).toBeDefined();
  expect(
    open?.some((arg) => /^WORKFLOW_RESULT_(RECORD_VERSION|ROW)=/.test(arg))
  ).toBe(false);
  expect(open).toContain('BDUI_FORCE_CALLER=conversation');
});
