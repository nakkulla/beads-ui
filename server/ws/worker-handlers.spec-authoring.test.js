import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MESSAGE_TYPES } from '../../app/protocol.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const ROOT = '/tmp/spec-authoring-ws';
const B = 'UI-spec';

vi.mock('../registry-watcher.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  getAvailableWorkspaces: vi.fn(() => [{ path: ROOT }])
}));
vi.mock('../bd.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  kvGetJson: vi.fn(async () => ({
    ok: true,
    found: true,
    value: {
      claude_spec_review_model: 'self',
      claude_plan_review_model: 'skip',
      codex_spec_review_model: 'self',
      codex_plan_review_model: 'skip'
    }
  })),
  kvSetJson: vi.fn(),
  runBdJsonProjected: vi.fn()
}));

const { runBdJsonProjected, kvGetJson, kvSetJson } = await import('../bd.js');
const { conversationSettingsStore, __resetConversationSettingsForTest } =
  await import('../conversation-settings.js');
const { getWorkerRuntime } = await import('../worker/runtime.js');
const { __registerWorkerAttachmentForTest, __resetWorkerAttachmentsForTest } =
  await import('../worker/attach.js');
const { emitQueueChanged } = await import('../worker/queue-events.js');
const { getAvailableWorkspaces } = await import('../registry-watcher.js');
const { cachedIssuePrefixFor, prewarmIssuePrefix } =
  await import('../worker/foreign-blocker-status.js');
const {
  __resetWorkspaceSnapshotRuntimeForTest,
  __setWorkspaceSnapshotCoordinatorFactoryForTest,
  requestWorkspaceSnapshot
} = await import('../workspace-snapshot-runtime.js');
const { setConnWorkspace } = await import('./context.js');
const {
  decorateQueue,
  fanout,
  handleSubscribeWorkerQueue,
  handleWorkerSpecAuthoringAutoOpen,
  handleWorkerSpecAuthoringSession,
  recordFollowupPlacement,
  __resetWorkerQueueForTest
} = await import('./worker-handlers.js');

/** @type {string} */
let tmp;
/** @type {any} */
let original_launcher;
/** @type {any} */
let target;
const launch = vi.fn();
const listPanes = vi.fn();

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-authoring-ws-'));
  vi.stubEnv('XDG_STATE_HOME', tmp);
  vi.stubEnv('BDUI_CONFIG_PATH', path.join(tmp, 'absent.toml'));
  __resetWorkerQueueForTest();
  __resetConversationSettingsForTest();
  conversationSettingsStore().set({
    expected_revision: 0,
    values: { auto_launch: false }
  });
  target = {
    id: B,
    status: 'open',
    labels: [],
    metadata: { route: 'spec_backed' }
  };
  vi.mocked(runBdJsonProjected).mockImplementation(
    /** @type {any} */ (
      async (/** @type {any} */ _projection, /** @type {string[]} */ args) =>
        args[0] === 'show'
          ? {
              ok: true,
              data: args[1] === B ? target : { id: args[1], status: 'open' }
            }
          : { ok: false, error: { code: 'bd_exit_error', message: 'unused' } }
    )
  );
  const runtime = getWorkerRuntime();
  original_launcher = runtime.interactiveLauncher;
  listPanes.mockReset().mockResolvedValue({ ok: true, rows: [] });
  launch.mockReset().mockResolvedValue({
    session: 'launched',
    placement: 'user',
    tmux_session: 'personal',
    tmux_window: B,
    pane_id: '%1'
  });
  runtime.interactiveLauncher = /** @type {any} */ ({
    listPanes,
    launch,
    readBridgeThreads: () => new Map()
  });
  const store = runtime.queueStore;
  store.place(ROOT, {
    bead_id: 'UI-original',
    expected_revision: store.snapshot(ROOT).revision
  });
  store.recordAdmission(ROOT, {
    bead_id: 'UI-original',
    reason: 'prerequisite_unmet',
    blockers: [{ id: B, rig: null, status: 'open' }]
  });
});

afterEach(() => {
  getWorkerRuntime().interactiveLauncher = original_launcher;
  vi.mocked(getAvailableWorkspaces).mockReset();
  __resetWorkspaceSnapshotRuntimeForTest();
  __resetWorkerQueueForTest();
  __resetConversationSettingsForTest();
  vi.unstubAllEnvs();
  removeTempDir(tmp);
});

async function seedForeignSpecAuthoring() {
  const owner = path.join(tmp, 'owner');
  const blocker = 'OTHER-spec';
  const original = 'UI-foreign-original';
  const url = 'https://discord.com/channels/101/202';
  vi.mocked(getAvailableWorkspaces).mockReturnValue(
    /** @type {ReturnType<typeof getAvailableWorkspaces>} */ ([
      { path: ROOT },
      { path: owner }
    ])
  );
  vi.mocked(runBdJsonProjected).mockResolvedValueOnce(
    /** @type {any} */ ({ ok: true, data: { issue_prefix: 'OTHER' } })
  );
  prewarmIssuePrefix(owner, ROOT);
  await vi.waitFor(() => expect(cachedIssuePrefixFor(owner)).toBe('OTHER'));
  __setWorkspaceSnapshotCoordinatorFactoryForTest(
    /** @type {any} */ (
      () => ({
        getSnapshot: () => ({
          id_index: new Map([[blocker, { ...target, id: blocker }]]),
          ready_explain: { ready: [] }
        }),
        request: async () => ({ ok: false })
      })
    )
  );
  await requestWorkspaceSnapshot(owner, 'test');
  const runtime = getWorkerRuntime();
  vi.spyOn(runtime.interactiveLauncher, 'readBridgeThreads').mockReturnValue(
    /** @type {any} */ (
      new Map([
        ['draft-session', { url }],
        ['unrelated-session', { url: 'https://discord.com/channels/101/303' }]
      ])
    )
  );
  const store = runtime.queueStore;
  for (const [kind, session_id] of [
    ['inquiry', 'unrelated-session'],
    ['spec_authoring', 'draft-session']
  ]) {
    store.recordInteractiveSession(owner, {
      bead_id: blocker,
      kind,
      session_id,
      provider: 'claude',
      state: 'live',
      pane_id: '%1',
      tmux_session: 'inquiry',
      tmux_window: blocker,
      launched_at: 1000,
      turn_state: 'running',
      turn_state_since: 2000,
      last_message: { text: '범위 확인을 마쳤습니다.', at: 2500 }
    });
  }
  store.place(ROOT, {
    bead_id: original,
    expected_revision: store.snapshot(ROOT).revision
  });
  store.recordAdmission(ROOT, {
    bead_id: original,
    reason: 'prerequisite_unmet',
    blockers: [{ id: blocker, rig: 'OTHER', status: 'open' }]
  });
  return { owner, blocker, original, store, url };
}

test('projects the foreign prerequisite authoring window with its own Discord thread', async () => {
  const { owner, blocker, original, store, url } =
    await seedForeignSpecAuthoring();

  const projected = /** @type {any} */ (
    decorateQueue(ROOT, store.snapshot(ROOT))
  );

  expect(projected.spec_authoring[original]).toMatchObject([
    {
      bead_id: blocker,
      root_dir: owner,
      interactive_session: {
        kind: 'spec_authoring',
        discord_url: url,
        turn_state: 'running',
        turn_state_since: 2000,
        last_message: { text: '범위 확인을 마쳤습니다.' }
      }
    }
  ]);
});

test('pushes foreign prerequisite turn updates to the original workspace subscriber', async () => {
  const { owner, blocker, store } = await seedForeignSpecAuthoring();
  /** @type {any} */
  const socket = { send: vi.fn(), readyState: 1, OPEN: 1 };
  setConnWorkspace(socket, { root_dir: ROOT, db_path: '' });
  handleSubscribeWorkerQueue(socket, {
    id: 'subscribe-spec',
    type: 'subscribe-worker-queue',
    payload: { id: 'spec' }
  });
  socket.send.mockClear();

  store.updateInteractiveSession(owner, `${blocker}:spec_authoring`, {
    turn_state: 'question',
    last_message: { text: '다음 범위를 확인해 주세요.', at: 3000 }
  });
  emitQueueChanged(owner);

  expect(socket.send.mock.calls).toEqual([
    [expect.stringContaining('다음 범위를 확인해 주세요.')]
  ]);
});

test('pushes the card of the original when its foreign prerequisite is placed', async () => {
  const { owner, blocker, store } = await seedForeignSpecAuthoring();
  /** @type {any} */
  const socket = { send: vi.fn(), readyState: 1, OPEN: 1 };
  setConnWorkspace(socket, { root_dir: ROOT, db_path: '' });
  handleSubscribeWorkerQueue(socket, {
    id: 'subscribe-place',
    type: 'subscribe-worker-queue',
    payload: { id: 'spec' }
  });
  socket.send.mockClear();
  const placed = store.place(owner, {
    bead_id: blocker,
    expected_revision: store.snapshot(owner).revision
  });

  fanout(owner, /** @type {any} */ (placed.queue));

  expect(socket.send).toHaveBeenCalledOnce();
  expect(
    /** @type {any} */ (decorateQueue(ROOT, store.snapshot(ROOT)))
      .spec_authoring
  ).toEqual({});
});

/**
 * @param {number} [revision]
 * @param {Record<string,unknown>} [extra]
 */
async function click(
  revision = getWorkerRuntime().queueStore.snapshot(ROOT).revision,
  extra = {}
) {
  /** @type {any} */
  const socket = { send: vi.fn(), readyState: 1, OPEN: 1 };
  setConnWorkspace(socket, { root_dir: ROOT, db_path: '' });
  await handleWorkerSpecAuthoringSession(socket, {
    id: 'spec',
    type: 'worker-spec-authoring-session',
    payload: { bead_id: B, expected_revision: revision, ...extra }
  });
  return JSON.parse(socket.send.mock.calls.at(-1)[0]).payload;
}

test('opens a click with switch off and no attempt or failure', async () => {
  const before = getWorkerRuntime().queueStore.snapshot(ROOT);

  const result = await click();

  expect(result).toMatchObject({ launched: true, conflict: false });
  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({ key: B, cwd: ROOT, placement: 'user' })
  );
  expect(getWorkerRuntime().queueStore.snapshot(ROOT).queue).toEqual(
    before.queue
  );
  expect(getWorkerRuntime().queueStore.snapshot(ROOT).attempts).toEqual({});
});

test('opens a click despite an automatic once record', async () => {
  getWorkerRuntime().queueStore.claimSpecAuthoring(ROOT, B);

  const result = await click();

  expect(result.launched).toBe(true);
});

test('refuses a live conversation on the blocker row', async () => {
  getWorkerRuntime().queueStore.recordInteractiveSession(ROOT, {
    bead_id: B,
    kind: 'inquiry',
    provider: 'claude',
    pane_id: '%2',
    tmux_session: 'old',
    tmux_window: B,
    state: 'live',
    launched_at: 1
  });

  const result = await click();

  expect(result).toMatchObject({
    launched: false,
    reason: 'live_conversation'
  });
  expect(launch).not.toHaveBeenCalled();
});

test('lets concurrent prechecks inspect the same target without reserving it', async () => {
  const before = getWorkerRuntime().queueStore.snapshot(ROOT);

  const replies = await Promise.all([
    click(before.revision, { precheck: true }),
    click(before.revision, { precheck: true })
  ]);

  for (const reply of replies) {
    expect(reply).toMatchObject({
      launched: false,
      review_target: { runtime: 'claude', mode: 'fresh' }
    });
  }
  expect(launch).not.toHaveBeenCalled();
  expect(getWorkerRuntime().queueStore.snapshot(ROOT)).toEqual(before);
});

test('refuses a Bead that no longer targets spec authoring', async () => {
  target.status = 'in_progress';

  const result = await click();

  expect(result).toMatchObject({ launched: false, reason: 'not_target' });
  expect(launch).not.toHaveBeenCalled();
});

test('refuses unavailable tmux without creating a record', async () => {
  listPanes.mockResolvedValue({ ok: false, error: 'unavailable' });

  const result = await click();

  expect(result).toMatchObject({ launched: false, reason: 'mux_unavailable' });
  expect(
    getWorkerRuntime().queueStore.snapshot(ROOT).interactive_sessions
  ).toEqual({});
});

test('rejects a stale revision before launching a target', async () => {
  const result = await click(-1);

  expect(result.conflict).toBe(true);
  expect(launch).not.toHaveBeenCalled();
  expect(
    getWorkerRuntime().queueStore.snapshot(ROOT).interactive_sessions
  ).toEqual({});
});

describe('non-blocking follow-up click', () => {
  /** @param {any} patch */
  function makeFollowup(patch = {}) {
    const store = getWorkerRuntime().queueStore;
    store.clearAdmission(ROOT, 'UI-original');
    Object.assign(target, patch);
    vi.mocked(runBdJsonProjected).mockImplementation(
      /** @type {any} */ (
        async (/** @type {string} */ projection) => {
          if (projection === 'show') {
            return { ok: true, data: target };
          }
          return {
            ok: true,
            data: [
              { id: 'UI-source', dependency_type: 'discovered-from' },
              { id: 'UI-blocker', dependency_type: 'blocks' }
            ]
          };
        }
      )
    );
    return store;
  }

  test('opens an old follow-up draft with no source attempt and the switch off', async () => {
    const store = makeFollowup({ spec_id: 'draft.md' });
    store.claimSpecAuthoring(ROOT, B, true);

    const result = await click();

    expect(result.launched).toBe(true);
    const prompt = launch.mock.calls[0][0].commandArgs.at(-1);
    expect(prompt.split('\n')[0]).toContain('후속의 스펙을 쓰도록 열린');
    expect(prompt.split('\n')[0]).not.toContain('Worker');
    expect(prompt).toContain('- 출처 Bead 목록: UI-source');
    expect(prompt).not.toContain('UI-blocker');
    expect(prompt).toContain('- 출처 attempt: (없음)');
    expect(prompt).toContain('- 열린 경로: 클릭');
  });

  test('refuses a follow-up whose row now has a live conversation', async () => {
    const store = makeFollowup();
    store.recordInteractiveSession(ROOT, {
      bead_id: B,
      kind: 'inquiry',
      provider: 'claude',
      pane_id: '%2',
      tmux_session: 'old',
      tmux_window: B,
      state: 'live',
      launched_at: 1
    });

    const result = await click();

    expect(result.reason).toBe('live_conversation');
    expect(launch).not.toHaveBeenCalled();
  });
});

test('prechecks a new conversation before launching with its human answers', async () => {
  const empty = /** @type {const} */ ({ ok: true, found: true, value: {} });
  vi.mocked(kvGetJson)
    .mockResolvedValueOnce(empty)
    .mockResolvedValueOnce(empty);
  const before = getWorkerRuntime().queueStore.snapshot(ROOT);
  const answers = { spec: { model: 'skip' }, plan: { model: 'self' } };

  const state = await click(before.revision, { precheck: true });

  expect(state).toMatchObject({
    launched: false,
    review_target: { runtime: 'claude' },
    review_stages: { spec: '', plan: '' }
  });
  expect(launch).not.toHaveBeenCalled();
  expect(getWorkerRuntime().queueStore.snapshot(ROOT)).toEqual(before);

  const result = await click(before.revision, {
    review_target: state.review_target,
    review_answers: answers
  });

  expect(result.launched).toBe(true);
  expect(kvSetJson).not.toHaveBeenCalled();
  expect(
    JSON.parse(launch.mock.calls[0][0].env.WORKFLOW_SESSION_REVIEW)
  ).toEqual({ runtime: 'claude', ...answers });
  expect(
    vi
      .mocked(runBdJsonProjected)
      .mock.calls.every(([, args]) => args[0] !== 'update')
  ).toBe(true);
});

test('returns a changed runtime before opening the spec authoring window', async () => {
  const state = await click(undefined, { precheck: true });
  conversationSettingsStore().set({
    expected_revision: 1,
    values: { fresh_runtime: 'agy' }
  });

  const result = await click(undefined, { review_target: state.review_target });

  expect(result).toMatchObject({
    launched: false,
    review_target: { runtime: 'agy' },
    review_stages: { spec: '', plan: '' }
  });
  expect(launch).not.toHaveBeenCalled();
});

describe('the switch of the repository', () => {
  const TYPE = 'worker-queue-set-spec-authoring-auto-open';

  const queueStore = () => getWorkerRuntime().queueStore;

  /**
   * @param {boolean|string} enabled
   * @param {number} [expected_revision]
   */
  function set(
    enabled,
    expected_revision = queueStore().snapshot(ROOT).revision
  ) {
    /** @type {any} */
    const socket = { send: vi.fn(), readyState: 1, OPEN: 1 };
    setConnWorkspace(socket, { root_dir: ROOT, db_path: '' });
    handleWorkerSpecAuthoringAutoOpen(socket, {
      id: 'switch',
      type: TYPE,
      payload: { root_dir: ROOT, enabled, expected_revision, queue_actions: 1 }
    });
    return JSON.parse(socket.send.mock.calls.at(-1)[0]);
  }

  /** Attach a scheduler of which only the reopening is watched. */
  function attached() {
    const reopenDisabledSpecs = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      ROOT,
      /** @type {any} */ ({ scheduler: { reopenDisabledSpecs } })
    );
    return reopenDisabledSpecs;
  }

  afterEach(() => {
    __resetWorkerAttachmentsForTest();
  });

  test('is a routed message type', () => {
    expect(MESSAGE_TYPES).toContain(TYPE);
  });

  test('saves at the current revision and shows what applies', () => {
    const { payload } = set(false);

    expect(payload).toMatchObject({
      applied: true,
      conflict: false,
      queue: {
        spec_authoring_auto_open: false,
        spec_authoring_auto_open_effective: false
      }
    });
  });

  test('shows the installation setting while nothing was chosen', () => {
    const queue = /** @type {any} */ (
      decorateQueue(ROOT, queueStore().snapshot(ROOT))
    );

    expect(queue.spec_authoring_auto_open).toBeNull();
    expect(typeof queue.spec_authoring_auto_open_effective).toBe('boolean');
  });

  test('saves across an unrelated change of the queue', () => {
    set(false);
    const { revision } = queueStore().snapshot(ROOT);
    queueStore().place(ROOT, {
      bead_id: 'UI-unrelated',
      expected_revision: revision
    });

    const { payload } = set(true, revision);

    expect(payload).toMatchObject({
      applied: true,
      queue: { spec_authoring_auto_open: true }
    });
  });

  test('refuses an old revision after the switch went there and back', () => {
    set(true);
    const { revision } = queueStore().snapshot(ROOT);
    set(false);
    set(true);

    const { payload } = set(false, revision);

    expect(payload).toMatchObject({
      applied: false,
      conflict: true,
      reason: 'selection_changed',
      queue: { spec_authoring_auto_open: true }
    });
  });

  test('refuses a value that is no boolean', () => {
    const reply = set('true');

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
  });

  test('opens what was kept closed when it comes on', () => {
    const reopen = attached();
    set(false);

    set(true);

    expect(reopen).toHaveBeenCalledExactlyOnceWith(ROOT);
  });

  test('opens nothing when it goes off or was already on', () => {
    const reopen = attached();
    set(true);
    reopen.mockClear();

    set(true);
    set(false);

    expect(reopen).not.toHaveBeenCalled();
  });

  test('keeps the save when the reopening fails', async () => {
    attached().mockRejectedValue(new Error('no window'));
    set(false);

    const { payload } = set(true);
    await Promise.resolve();

    expect(payload.applied).toBe(true);
  });
});

test('notes a click on the record the switch left', async () => {
  const store = getWorkerRuntime().queueStore;
  store.claimSpecAuthoring(ROOT, B);
  store.finishSpecAuthoring(ROOT, B, {
    session: 'not_launched',
    reason: 'disabled'
  });

  await click();

  expect(store.snapshot(ROOT).spec_authoring_launches[B]).toMatchObject({
    reason: 'disabled',
    clicked_at: expect.any(Number)
  });
});

describe('cards of a prerequisite and its original', () => {
  /** @param {Record<string, any>} issue */
  async function seedIssue(issue) {
    __setWorkspaceSnapshotCoordinatorFactoryForTest(
      /** @type {any} */ (
        () => ({
          getSnapshot: () => ({
            all: [issue],
            id_index: new Map([[issue.id, issue]]),
            ready_explain: { ready: [], blocked: [] },
            edges_in: new Map(),
            blocks_in: new Map(),
            blocks_out: new Map()
          }),
          request: async () => ({ ok: false })
        })
      )
    );
    await requestWorkspaceSnapshot(ROOT, 'test');
  }

  const small = {
    id: B,
    status: 'open',
    labels: [],
    metadata: { route: 'quick_fix' }
  };

  test('carry the mark of a prerequisite a person has to queue', async () => {
    await seedIssue(small);
    const store = getWorkerRuntime().queueStore;
    store.claimDirectPlacementNotice(ROOT, B);

    const queue = /** @type {any} */ (
      decorateQueue(ROOT, store.snapshot(ROOT))
    );

    const target = {
      bead_id: B,
      root_dir: ROOT,
      originals: [{ bead_id: 'UI-original', root_dir: ROOT }]
    };
    expect(queue.direct_placement).toEqual({
      [B]: [target],
      'UI-original': [target]
    });
    expect(queue).not.toHaveProperty('direct_placement_notices');
  });

  test('carry no mark that nothing was said about', async () => {
    await seedIssue(small);
    const store = getWorkerRuntime().queueStore;

    const queue = decorateQueue(ROOT, store.snapshot(ROOT));

    expect(queue).not.toHaveProperty('direct_placement');
  });

  test('show the spec window to an original waiting in its own window', async () => {
    await seedIssue(target);
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(ROOT, {
      expected_revision: store.snapshot(ROOT).revision,
      attempt: /** @type {any} */ ({
        attempt_id: 'kept',
        bead_id: 'UI-kept',
        status: 'running',
        transport: 'hub',
        started_at: 1,
        continuity: {
          phase: 'waiting',
          slot: false,
          wait: 'prerequisite',
          stop_id: 'stop'
        },
        prerequisite_wait: {
          stop_id: 'stop',
          blockers: [{ id: B, rig: null, status: 'open' }]
        }
      })
    });

    const queue = /** @type {any} */ (
      decorateQueue(ROOT, store.snapshot(ROOT))
    );

    expect(queue.spec_authoring['UI-kept']).toMatchObject([
      { bead_id: B, root_dir: ROOT, state: 'spec_needed' }
    ]);
  });
});

describe('a small follow-up a stopped parent left unqueued', () => {
  const CHILD = 'UI-child';

  /** @param {any} read */
  async function leftBehind(read) {
    vi.mocked(kvGetJson).mockImplementation(async () => read);
    const child = {
      id: CHILD,
      status: 'open',
      labels: [],
      metadata: { route: 'quick_fix' }
    };
    __setWorkspaceSnapshotCoordinatorFactoryForTest(
      /** @type {any} */ (
        () => ({
          getSnapshot: () => ({
            all: [child],
            id_index: new Map([[CHILD, child]]),
            ready_explain: { ready: [], blocked: [] },
            edges_in: new Map([
              ['UI-parent', [{ issue_id: CHILD, type: 'discovered-from' }]]
            ]),
            blocks_in: new Map(),
            blocks_out: new Map()
          }),
          request: async () => ({ ok: false })
        })
      )
    );
    await requestWorkspaceSnapshot(ROOT, 'test');
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(ROOT, {
      expected_revision: store.snapshot(ROOT).revision,
      attempt: {
        attempt_id: 'parent',
        bead_id: 'UI-parent',
        status: 'stopped',
        started_at: 1
      }
    });
    return () =>
      /** @type {any} */ (decorateQueue(ROOT, store.snapshot(ROOT)))
        .followup_status[CHILD].reason;
  }

  afterEach(() => {
    vi.mocked(kvGetJson).mockReset();
  });

  test('says the repository queues nothing by itself once that was read', async () => {
    const reason = await leftBehind({
      ok: true,
      found: true,
      value: { followup_auto_placement: false }
    });

    const cold = reason();

    expect(cold).toBe('후속 미배치 · 배치 요청 미확인');
    await vi.waitFor(() =>
      expect(reason()).toBe('자동 배치 꺼짐 · 대기열에 직접 올리세요')
    );
  });

  test.each([
    ['is on', { ok: true, found: true, value: {} }],
    ['cannot be read', { ok: false, error: 'busy' }]
  ])('keeps its wording while the setting %s', async (_name, read) => {
    const reason = await leftBehind(read);
    reason();
    await vi.waitFor(() => expect(kvGetJson).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));

    const after = reason();

    expect(after).toBe('후속 미배치 · 배치 요청 미확인');
  });

  test('follows a saved setting without another read', async () => {
    const reason = await leftBehind({ ok: true, found: true, value: {} });
    reason();
    await vi.waitFor(() => expect(kvGetJson).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    const reads = vi.mocked(kvGetJson).mock.calls.length;

    recordFollowupPlacement(ROOT, false);

    expect(reason()).toBe('자동 배치 꺼짐 · 대기열에 직접 올리세요');
    expect(vi.mocked(kvGetJson).mock.calls.length).toBe(reads);
  });
});
