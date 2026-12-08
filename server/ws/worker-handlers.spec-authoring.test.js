import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
  handleSubscribeWorkerQueue,
  handleWorkerSpecAuthoringSession,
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
