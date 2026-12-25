/**
 * The shared `place` body (UI-1gpj §3.3) — the WS mutation and the HTTP route
 * both run exactly this, so its four outcomes and its fanout obligation are
 * pinned here rather than only through one of the two callers.
 *
 * `ws/worker-handlers.js` is mocked wholesale (no `importOriginal`): the two
 * symbols this module borrows from it are all it needs, and faking them keeps
 * the deliberate import cycle out of the test graph while making every fanout
 * argument observable.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const state = vi.hoisted(() => ({
  /** @type {Array<{ workspace_key: string, queue: any }>} */
  fanout_calls: [],
  /** @type {Array<{ lane: unknown, bead_id: string }>} */
  lane_edge_calls: []
}));

vi.mock('../ws/worker-handlers.js', () => ({
  /**
   * @param {string} workspace_key
   * @param {any} queue
   */
  fanout: (workspace_key, queue) => {
    state.fanout_calls.push({ workspace_key, queue });
  },
  /**
   * @param {string} _workspace_key
   * @param {any} _queue
   * @param {unknown} lane
   * @param {string} bead_id
   */
  laneBlocksEdges: (_workspace_key, _queue, lane, bead_id) => {
    state.lane_edge_calls.push({ lane, bead_id });
    return [];
  }
}));

const bd = vi.hoisted(() => ({ run: vi.fn() }));
// The prerequisite read of a serial seat. Nothing is known unless a test says.
vi.mock('../bd.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  runBdJsonProjected: bd.run
}));

const {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest,
  __setUnattachedAdmissionCheckForTest
} = await import('./attach.js');
const { __resetWorkerRuntimeForTest, getWorkerRuntime } =
  await import('./runtime.js');
const { placeBeadInQueue, recoverSubmittedPlacements } =
  await import('./queue-place.js');
const { queueFilePath } = await import('./state-paths.js');
const { placeBundleInQueue } = await import('./queue-place-bundle.js');
const { createScheduler } = await import('./scheduler.js');
const { createSpecAuthoring } = await import('./spec-authoring.js');
const { __setTimingOverridesForTest } = await import('../timing-settings.js');

const WS = '/tmp/example/queue-place-repo';

/** @type {string} */
let tmp_state;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-queue-place-'));
  process.env.XDG_STATE_HOME = tmp_state;
  state.fanout_calls = [];
  state.lane_edge_calls = [];
  bd.run.mockReset().mockResolvedValue({ ok: false });
  __setUnattachedAdmissionCheckForTest(async () => ({ ok: true }));
  __resetWorkerRuntimeForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetWorkerAttachmentsForTest();
  __setTimingOverridesForTest({});
  vi.useRealTimers();
  __resetWorkerRuntimeForTest();
  __setUnattachedAdmissionCheckForTest(async () => ({ ok: true }));
  delete process.env.XDG_STATE_HOME;
  removeTempDir(tmp_state);
});

/**
 * @returns {import('./queue-store.js').Queue}
 */
function snapshot() {
  return getWorkerRuntime().queueStore.snapshot(WS);
}

test('prevents a delayed automatic submission from reviving a removed seat', async () => {
  const store = getWorkerRuntime().queueStore;
  const request = {
    bead_id: 'UI-a',
    auto_position: true,
    expected_revision: 0
  };
  await placeBeadInQueue(WS, request);
  store.remove(WS, { bead_id: 'UI-a', expected_revision: 1 });

  const delayed = await placeBeadInQueue(WS, request);

  expect(delayed.conflict).toBe(true);
  expect(snapshot().queue).toEqual([]);
});

/** @param {string[]} [blockers] */
function followupIssue(blockers = []) {
  const description = 'reviewed body';
  const digest = createHash('sha256')
    .update(description)
    .digest('hex')
    .slice(0, 12);
  return {
    id: 'UI-child',
    status: 'open',
    description,
    metadata: { route: 'quick_fix', quick_fix_review: 'codex@' + digest },
    dependencies: [
      { dependency_type: 'discovered-from', id: 'UI-source' },
      ...blockers.map((id) => ({ dependency_type: 'blocks', id }))
    ]
  };
}

function parentAndRequest() {
  const store = getWorkerRuntime().queueStore;
  const result = store.appendAttempt(WS, {
    expected_revision: 0,
    attempt: { bead_id: 'UI-source', attempt_id: 'parent', status: 'running' }
  });
  return {
    bead_id: 'UI-child',
    lane: 's1',
    expected_revision: result.queue.revision
  };
}

/** @param {string[]} [blockers] */
async function interruptedRequest(blockers = []) {
  const input = parentAndRequest();
  __setUnattachedAdmissionCheckForTest(
    vi
      .fn()
      .mockResolvedValueOnce({ ok: true, issue: followupIssue(blockers) })
      .mockResolvedValue({ ok: false, reason: 'bd_snapshot_failed' })
  );
  await placeBeadInQueue(WS, input, true);
  return input;
}

function admitFollowup() {
  __setUnattachedAdmissionCheckForTest(async () => ({
    ok: true,
    issue: followupIssue()
  }));
}

test('recovers the original seat on the first paused scheduler pass after a parent stops', async () => {
  await interruptedRequest();
  getWorkerRuntime().queueStore.updateAttempt(WS, {
    attempt_id: 'parent',
    patch: { status: 'stopped' }
  });
  __resetWorkerRuntimeForTest();
  const scheduler = createScheduler(
    /** @type {any} */ ({
      store: getWorkerRuntime().queueStore,
      usageReceipts: {},
      recoverSubmittedPlacements
    })
  );
  admitFollowup();

  await scheduler.tick(WS);

  expect(snapshot()).toMatchObject({
    auto_advance: false,
    serial_lanes: [{ entries: [{ bead_id: 'UI-child' }] }],
    followup_requests: { 'UI-child': { state: 'consumed' } }
  });
  expect(Object.values(snapshot().attempts).map((a) => a.bead_id)).toEqual([
    'UI-source'
  ]);
});

test('rejects a changed lane order after reload', async () => {
  await interruptedRequest();
  getWorkerRuntime().queueStore.place(WS, {
    bead_id: 'other',
    lane: 's1',
    expected_revision: snapshot().revision
  });
  __resetWorkerRuntimeForTest();
  admitFollowup();

  await recoverSubmittedPlacements(WS);

  expect(snapshot()).toMatchObject({
    serial_lanes: [{ entries: [{ bead_id: 'other' }] }],
    followup_requests: { 'UI-child': { state: 'changed' } }
  });
});

test('resumes a pending middle seat after restart using the original automatic submission', async () => {
  const input = parentAndRequest();
  const store = getWorkerRuntime().queueStore;
  store.place(WS, {
    bead_id: 'UI-other',
    lane: 's1',
    expected_revision: input.expected_revision
  });
  const request = {
    ...input,
    expected_revision: snapshot().revision,
    auto_position: true
  };
  const automatic = {
    ...request,
    auto_selection: { lane: request.lane },
    index: 0,
    source_id: 'UI-source',
    digest: followupIssue().metadata.quick_fix_review.split('@')[1],
    blockers: [],
    prior_attempt_ids: [],
    blocks_edges: []
  };
  store.acceptFollowup(WS, automatic);
  __resetWorkerRuntimeForTest();
  admitFollowup();

  const result = await placeBeadInQueue(WS, request, true);

  expect(result).toMatchObject({ applied: true, lane: 's1', index: 0 });
  expect(snapshot().serial_lanes[0].entries.map((row) => row.bead_id)).toEqual([
    'UI-child',
    'UI-other'
  ]);
});

test('joins identical automatic follow-ups that enter admission together', async () => {
  const request = { ...parentAndRequest(), auto_position: true };
  const check = vi.fn(async () => ({ ok: true, issue: followupIssue() }));
  __setUnattachedAdmissionCheckForTest(check);

  const [first, duplicate] = await Promise.all([
    placeBeadInQueue(WS, request, true),
    placeBeadInQueue(WS, { ...request }, true)
  ]);

  expect(first.applied).toBe(true);
  expect(duplicate).toMatchObject({
    applied: true,
    conflict: false,
    lane: 's1',
    index: 0,
    positions: [
      { bead_id: request.bead_id, lane: 's1', index: 0, source: 'reused' }
    ],
    queue: { revision: request.expected_revision + 2 }
  });
  expect(check).toHaveBeenCalledTimes(3);
  expect(snapshot().serial_lanes[0].entries).toHaveLength(1);
});

test('shares the pending outcome when a simultaneous automatic follow-up loses its final read', async () => {
  const request = { ...parentAndRequest(), auto_position: true };
  const issue = followupIssue();
  const check = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, issue })
    .mockResolvedValueOnce({ ok: true, issue })
    .mockResolvedValueOnce({ ok: false, reason: 'bd_snapshot_failed' })
    .mockResolvedValue({ ok: true, issue });
  __setUnattachedAdmissionCheckForTest(check);

  const [first, duplicate] = await Promise.all([
    placeBeadInQueue(WS, request, true),
    placeBeadInQueue(WS, { ...request }, true)
  ]);

  expect(duplicate).toEqual(first);
  expect(check).toHaveBeenCalledTimes(3);
  expect(snapshot().followup_requests[request.bead_id].state).toBe('pending');
  expect(snapshot().serial_lanes[0].entries).toEqual([]);
});

test('keeps a different directive separate during automatic follow-up admission', async () => {
  const request = { ...parentAndRequest(), auto_position: true };
  admitFollowup();

  const [first, other] = await Promise.all(
    ['child:1', 'child:2'].map((ref) =>
      placeBeadInQueue(
        WS,
        { ...request, request_origin: { source: 'hermes_directive', ref } },
        true
      )
    )
  );

  expect(first.applied).toBe(true);
  expect(other).toMatchObject({ applied: false, conflict: true });
  expect(snapshot().request_origins[request.bead_id]).toMatchObject({
    ref: 'child:1'
  });
});

test('adopts a lost response when the parent retries alongside the scheduler', async () => {
  const input = await interruptedRequest();
  admitFollowup();

  const [outcome] = await Promise.all([
    placeBeadInQueue(WS, input, true),
    recoverSubmittedPlacements(WS)
  ]);
  const revision = snapshot().revision;
  const retry = await placeBeadInQueue(WS, input, true);

  expect([outcome, retry]).toEqual(
    Array(2).fill(
      expect.objectContaining({ applied: true, lane: 's1', index: 0 })
    )
  );
  expect(revision).toBe(input.expected_revision + 2);
  expect(snapshot().revision).toBe(revision);
});

test('keeps a cancellation made during the final read', async () => {
  const input = await interruptedRequest();
  __setUnattachedAdmissionCheckForTest(async () => {
    getWorkerRuntime().queueStore.remove(WS, {
      ...input,
      expected_revision: snapshot().revision
    });
    return { ok: true, issue: followupIssue() };
  });

  await recoverSubmittedPlacements(WS);

  expect(snapshot()).toMatchObject({
    serial_lanes: [{ entries: [] }],
    followup_requests: { 'UI-child': { state: 'cancelled' } }
  });
});

test.each(['submitted', 'pending'])(
  'honors a remove issued against the %s revision after insertion wins the race',
  async (observed) => {
    const input = await interruptedRequest();
    const expected_revision =
      observed === 'submitted' ? input.expected_revision : snapshot().revision;
    admitFollowup();
    await recoverSubmittedPlacements(WS);

    const removal = getWorkerRuntime().queueStore.remove(WS, {
      ...input,
      expected_revision
    });
    const late = await placeBeadInQueue(WS, input, true);

    expect(removal.ok).toBe(true);
    expect(late).toMatchObject({
      applied: false,
      queue: { serial_lanes: [{ entries: [] }] }
    });
  }
);

test('rejects old submissions after detail pruning and accepts a fresh placement', async () => {
  const input = parentAndRequest();
  admitFollowup();
  await placeBeadInQueue(WS, input, true);
  getWorkerRuntime().queueStore.remove(WS, {
    ...input,
    expected_revision: snapshot().revision
  });
  const file = queueFilePath(WS);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete saved.followup_requests;
  fs.writeFileSync(file, JSON.stringify(saved));
  __resetWorkerRuntimeForTest();

  const late = await placeBeadInQueue(WS, input, true);
  const fresh = await placeBeadInQueue(
    WS,
    { ...input, expected_revision: snapshot().revision },
    true
  );

  expect(late.applied).toBe(false);
  expect(fresh).toMatchObject({ applied: true, lane: 's1', index: 0 });
});

test.each([
  ['body', { description: 'edited' }, 'changed'],
  [
    'user wait',
    { metadata: { ...followupIssue().metadata, awaiting_user: 'answer' } },
    'held'
  ],
  ['defer', { status: 'deferred' }, 'held'],
  ['close', { status: 'closed' }, 'cancelled']
])(
  'terminates the original request after a %s change',
  async (_name, patch, state) => {
    const input = await interruptedRequest();
    __setUnattachedAdmissionCheckForTest(async () => ({
      ok: true,
      issue: { ...followupIssue(), ...Object(patch) }
    }));
    await recoverSubmittedPlacements(WS);
    admitFollowup();

    const late = await placeBeadInQueue(WS, input, true);

    expect(late).toMatchObject({
      applied: false,
      queue: {
        followup_requests: { 'UI-child': { state } },
        serial_lanes: [{ entries: [] }]
      }
    });
  }
);

test('adopts a new attempt without repeating placement', async () => {
  await interruptedRequest();
  getWorkerRuntime().queueStore.appendAttempt(WS, {
    expected_revision: snapshot().revision,
    attempt: {
      bead_id: 'UI-child',
      attempt_id: 'child-run',
      status: 'done',
      started_at: Date.now()
    }
  });

  await recoverSubmittedPlacements(WS);

  expect(snapshot()).toMatchObject({
    followup_requests: { 'UI-child': { state: 'consumed' } },
    serial_lanes: [{ entries: [] }]
  });
});

test.each([
  ['missing_description', ''],
  ['worker_ineligible', followupIssue().description]
])(
  'ends a follow-up refused for %s without checking it again',
  async (reason, description) => {
    await interruptedRequest();
    const check = vi.fn().mockResolvedValue({
      ok: false,
      reason,
      issue: { ...followupIssue(), description }
    });
    __setUnattachedAdmissionCheckForTest(check);

    await recoverSubmittedPlacements(WS);
    await recoverSubmittedPlacements(WS);

    expect(snapshot().followup_requests['UI-child'].state).toBe('changed');
    expect(check).toHaveBeenCalledTimes(1);
  }
);

test.each(['bd_snapshot_failed', 'gh_auth', 'gh_missing', 'gh_unknown'])(
  'retries a pending follow-up after %s',
  async (reason) => {
    await interruptedRequest();
    const issue = followupIssue();
    const check = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason, issue })
      .mockResolvedValueOnce({ ok: true, issue });
    __setUnattachedAdmissionCheckForTest(check);

    await recoverSubmittedPlacements(WS);
    const first = snapshot();
    await recoverSubmittedPlacements(WS);

    expect(first.followup_requests['UI-child'].state).toBe('pending');
    expect(
      snapshot().serial_lanes[0].entries.map((row) => row.bead_id)
    ).toEqual(['UI-child']);
  }
);

test.each(['screen', 'bundle', 'replan'])(
  'keeps the %s placement when the original request returns',
  async (action) => {
    const input = await interruptedRequest();
    const store = getWorkerRuntime().queueStore;
    const expected_revision = snapshot().revision;
    const bead_id = input.bead_id;
    if (action === 'screen') {
      store.place(WS, { expected_revision, bead_id });
    } else if (action === 'bundle') {
      store.placeBundle(WS, {
        expected_revision,
        lane: 's1',
        binds: [],
        steps: [
          { bead_id: 'first', index: 0 },
          { bead_id, index: 1 }
        ]
      });
    } else {
      store.replan(WS, {
        expected_revision,
        layout: { parallel: [bead_id], s1: [] },
        pins: {},
        added: [bead_id]
      });
    }
    const placed = snapshot();
    admitFollowup();

    const late = await placeBeadInQueue(WS, input, true);

    expect(late).toMatchObject({
      applied: true,
      lane: action === 'bundle' ? 's1' : 'parallel',
      index: action === 'bundle' ? 1 : 0
    });
    expect(snapshot().revision).toBe(placed.revision);
  }
);

test('ignores a completed attempt already present at acceptance', async () => {
  const input = parentAndRequest();
  const store = getWorkerRuntime().queueStore;
  const old = store.appendAttempt(WS, {
    expected_revision: input.expected_revision,
    attempt: {
      attempt_id: 'old',
      bead_id: input.bead_id,
      status: 'done',
      started_at: 1,
      finished_at: 2
    }
  });
  admitFollowup();

  const placed = await placeBeadInQueue(
    WS,
    { ...input, expected_revision: old.queue.revision },
    true
  );

  expect(placed).toMatchObject({ applied: true, lane: 's1', index: 0 });
});

test('retains an accepted follow-up when the second admission read fails', async () => {
  const input = parentAndRequest();
  __setUnattachedAdmissionCheckForTest(
    vi
      .fn()
      .mockResolvedValueOnce({ ok: true, issue: followupIssue() })
      .mockResolvedValue({ ok: false, reason: 'bd_snapshot_failed' })
  );

  const outcome = await placeBeadInQueue(
    WS,
    {
      ...input,
      request_origin: { source: 'hermes_directive', ref: 'child:1' }
    },
    true
  );
  __resetWorkerRuntimeForTest();
  admitFollowup();
  await recoverSubmittedPlacements(WS);

  expect(outcome).toMatchObject({
    applied: false,
    queue: {
      followup_requests: { 'UI-child': { state: 'pending' } },
      serial_lanes: expect.arrayContaining([{ id: 's1', entries: [] }])
    }
  });
  expect(outcome.queue.request_origins).toEqual({});
  const queue = snapshot();
  expect(queue.request_origins).toEqual({
    'UI-child': {
      source: 'hermes_directive',
      ref: 'child:1',
      at: queue.serial_lanes[0].entries[0].added_at
    }
  });
});

test('keeps first direct evidence on a bundle move without marking companions', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(100);
  await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    expected_revision: 0,
    request_origin: { source: 'ui_placement' }
  });

  const result = await placeBundleInQueue(WS, {
    expected_revision: snapshot().revision,
    lane: 's1',
    binds: [],
    steps: [
      { bead_id: 'UI-a', index: 0 },
      { bead_id: 'UI-b', index: 1 }
    ]
  });
  __resetWorkerRuntimeForTest();

  expect(result.applied).toBe(true);
  expect(snapshot().request_origins).toEqual({
    'UI-a': { source: 'ui_placement', at: 100 }
  });
});

test('promotes a seat once without changing attempts, retry budget or placement', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  const bead_id = 'UI-a';
  await placeBeadInQueue(WS, { bead_id, expected_revision: 0 });
  const retry = {
    cause: 'env',
    attempts: 2,
    max: 3,
    next_at: 900,
    origin_attempt_id: 'first'
  };
  getWorkerRuntime().queueStore.appendAttempt(WS, {
    expected_revision: snapshot().revision,
    attempt: { bead_id, attempt_id: 'second', status: 'retry_wait', retry }
  });
  const before = snapshot();

  clock.mockReturnValue(200);
  const direct = await placeBeadInQueue(WS, {
    bead_id,
    expected_revision: before.revision,
    request_origin: { source: 'ui_placement' }
  });
  clock.mockReturnValue(300);
  await placeBeadInQueue(
    WS,
    {
      bead_id,
      expected_revision: snapshot().revision,
      request_origin: { source: 'hermes_directive', ref: 'ref-1' }
    },
    true
  );
  await placeBeadInQueue(WS, {
    bead_id,
    expected_revision: snapshot().revision
  });
  __resetWorkerRuntimeForTest();

  expect(before.request_origins).toEqual({});
  expect(direct).toMatchObject({
    applied: true,
    conflict: false,
    lane: 'parallel',
    index: 0
  });
  const after = snapshot();
  expect(after.request_origins).toEqual({
    [bead_id]: { source: 'ui_placement', at: 200 }
  });
  expect(after.attempts.second.retry).toEqual(retry);
  expect(after.attempts).toEqual(before.attempts);
  expect(after.lineages).toEqual(before.lineages);
  expect(after.queue.map((entry) => entry.bead_id)).toEqual([bead_id]);
});

/** @param {string} bead_id */
function seedDoneWithOrigin(bead_id) {
  const file = queueFilePath(WS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const origin = { source: 'ui_placement', at: 10 };
  fs.writeFileSync(
    file,
    JSON.stringify({
      done: [{ bead_id, added_at: 10, request_origin: origin }],
      request_origins: { [bead_id]: origin }
    })
  );
}

test('forgets the completed run evidence when an automatic placement reopens it', async () => {
  seedDoneWithOrigin('A');
  expect(snapshot().request_origins).toEqual({
    A: { source: 'ui_placement', at: 10 }
  });

  const result = await placeBeadInQueue(WS, {
    bead_id: 'A',
    expected_revision: snapshot().revision
  });
  __resetWorkerRuntimeForTest();

  expect(result.applied).toBe(true);
  expect(snapshot().request_origins).toEqual({});
});

test('records the new direct evidence when a completed issue is placed again', async () => {
  seedDoneWithOrigin('A');
  vi.spyOn(Date, 'now').mockReturnValue(500);

  const result = await placeBeadInQueue(WS, {
    bead_id: 'A',
    expected_revision: snapshot().revision,
    request_origin: { source: 'entry_choice' }
  });
  __resetWorkerRuntimeForTest();

  expect(result.applied).toBe(true);
  expect(snapshot().request_origins).toEqual({
    A: { source: 'entry_choice', at: 500 }
  });
});

test('drops malformed or orphaned origins and strips unrelated fields on restore', () => {
  const file = queueFilePath(WS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      queue: ['A', 'B', 'C', 'D'].map((bead_id) => ({ bead_id, added_at: 10 })),
      request_origins: {
        A: { source: 'ui_placement', at: 10, ref: 'unused', detail: 'private' },
        B: { source: 'entry_choice', at: 1.5 },
        C: { source: 'unknown', at: 10 },
        D: { source: 'hermes_directive', at: 10, ref: 'invalid/ref' },
        E: { source: 'entry_choice', at: 10 }
      }
    })
  );

  const queue = snapshot();

  expect(queue.request_origins).toEqual({
    A: { source: 'ui_placement', at: 10 }
  });
});

test('admits a bundle with a stale revision after an unrelated write', async () => {
  const store = getWorkerRuntime().queueStore;
  store.load(WS);
  store.setAutoAdvance(WS, true);

  const outcome = await placeBundleInQueue(WS, {
    expected_revision: 0,
    lane: 's1',
    binds: [],
    steps: [{ bead_id: 'UI-a', index: 0 }]
  });

  expect(outcome).toMatchObject({
    applied: true,
    conflict: false,
    queue: { revision: 2 }
  });
});

test('applies a bundle after an unrelated write during admission', async () => {
  const store = getWorkerRuntime().queueStore;
  __setUnattachedAdmissionCheckForTest(async () => {
    await Promise.resolve();
    store.setAutoAdvance(WS, true);
    return { ok: true };
  });

  const outcome = await placeBundleInQueue(WS, {
    expected_revision: 0,
    lane: 's1',
    binds: [],
    steps: [{ bead_id: 'UI-a', index: 0 }]
  });

  expect(outcome).toMatchObject({
    applied: true,
    conflict: false,
    queue: { revision: 2, auto_advance: true }
  });
  expect(
    snapshot().serial_lanes[0].entries.map((entry) => entry.bead_id)
  ).toEqual(['UI-a']);
});

test('rejects a bundle when another row enters its lane during admission', async () => {
  const store = getWorkerRuntime().queueStore;
  __setUnattachedAdmissionCheckForTest(async () => {
    await Promise.resolve();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-b', lane: 's1' });
    return { ok: true };
  });

  const outcome = await placeBundleInQueue(WS, {
    expected_revision: 0,
    lane: 's1',
    binds: [],
    steps: [{ bead_id: 'UI-a', index: 0 }]
  });

  expect(outcome).toMatchObject({
    applied: false,
    conflict: true,
    queue: { revision: 1 }
  });
  expect(
    snapshot().serial_lanes[0].entries.map((entry) => entry.bead_id)
  ).toEqual(['UI-b']);
  expect(state.fanout_calls).toEqual([]);
});

test('records the refusal and leaves every lane untouched on admission refusal', async () => {
  __setUnattachedAdmissionCheckForTest(async () => ({
    ok: false,
    reason: 'worker_ineligible'
  }));

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    request_origin: { source: 'ui_placement' },
    expected_revision: 0
  });

  expect(outcome).toMatchObject({
    applied: false,
    conflict: false,
    admission_reason: 'worker_ineligible'
  });
  expect(snapshot().queue).toEqual([]);
  expect(snapshot().request_origins).toEqual({});
  expect(snapshot().admission['UI-a']).toMatchObject({
    reason: 'worker_ineligible'
  });
});

test('fans the refusal snapshot out exactly once', async () => {
  __setUnattachedAdmissionCheckForTest(async () => ({
    ok: false,
    reason: 'worker_ineligible'
  }));

  await placeBeadInQueue(WS, { bead_id: 'UI-a', expected_revision: 0 });

  expect(state.fanout_calls).toHaveLength(1);
  expect(state.fanout_calls[0].workspace_key).toBe(WS);
  expect(state.fanout_calls[0].queue.revision).toBe(snapshot().revision);
  expect(state.fanout_calls[0].queue.admission['UI-a']).toMatchObject({
    reason: 'worker_ineligible'
  });
});

test('fans nothing out when the identical refusal is already recorded', async () => {
  __setUnattachedAdmissionCheckForTest(async () => ({
    ok: false,
    reason: 'worker_ineligible'
  }));
  await placeBeadInQueue(WS, { bead_id: 'UI-a', expected_revision: 0 });
  const before = snapshot().revision;
  state.fanout_calls = [];

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    expected_revision: 0
  });

  expect(outcome.admission_reason).toBe('worker_ineligible');
  expect(snapshot().revision).toBe(before);
  expect(state.fanout_calls).toEqual([]);
});

test('degrades a throwing admission check to a git_error refusal', async () => {
  __setUnattachedAdmissionCheckForTest(async () => {
    throw new Error('git exploded');
  });

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    expected_revision: 0
  });

  expect(outcome).toMatchObject({
    applied: false,
    admission_reason: 'git_error'
  });
  expect(snapshot().admission['UI-a']).toMatchObject({ reason: 'git_error' });
});

test('places an admitted bead in the named serial lane and reports its seat', async () => {
  getWorkerRuntime().queueStore.setSerialLaneCount(WS, {
    expected_revision: 0,
    count: 2
  });
  state.fanout_calls = [];

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    lane: 's2',
    expected_revision: snapshot().revision
  });

  expect(outcome).toMatchObject({ applied: true, lane: 's2', index: 0 });
  expect(
    snapshot().serial_lanes[1].entries.map((entry) => entry.bead_id)
  ).toEqual(['UI-a']);
  expect(state.lane_edge_calls).toEqual([{ lane: 's2', bead_id: 'UI-a' }]);
});

test('reports the seat an explicit index produced', async () => {
  await placeBeadInQueue(WS, { bead_id: 'UI-a', expected_revision: 0 });

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-b',
    index: 0,
    expected_revision: snapshot().revision
  });

  expect(outcome).toMatchObject({ applied: true, lane: 'parallel', index: 0 });
  expect(snapshot().queue.map((entry) => entry.bead_id)).toEqual([
    'UI-b',
    'UI-a'
  ]);
});

test('accepts a stale revision when the placement tick records grace without moving the seat', async () => {
  vi.useFakeTimers();
  __setTimingOverridesForTest({ queue_grace_seconds: 20 });
  const store = getWorkerRuntime().queueStore;
  store.setAutoAdvance(WS, true);
  const scheduler = createScheduler(
    /** @type {any} */ ({
      store,
      usageReceipts: {},
      publishActivity: () => {}
    })
  );
  __registerWorkerAttachmentForTest(WS, /** @type {any} */ ({ scheduler }));

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    lane: 's1',
    expected_revision: snapshot().revision
  });
  const latest = snapshot();
  const next = await placeBeadInQueue(WS, {
    bead_id: 'UI-b',
    lane: 's1',
    expected_revision: outcome.queue.revision
  });

  expect(outcome.applied).toBe(true);
  expect(latest.revision).toBeGreaterThan(outcome.queue.revision);
  expect(latest.admission['UI-a']).toMatchObject({ reason: 'grace_period' });
  expect(latest.serial_lanes).toEqual(outcome.queue.serial_lanes);
  expect(next).toMatchObject({ applied: true, lane: 's1', index: 1 });
});

test('keeps one queued seat through a GitHub wait, a restart and a duplicate submission', async () => {
  __setUnattachedAdmissionCheckForTest(async () => ({
    ok: true,
    github_wait: true
  }));
  const input = { bead_id: 'UI-a', expected_revision: 0 };

  const placed = await placeBeadInQueue(WS, input);
  __resetWorkerRuntimeForTest();
  await placeBeadInQueue(WS, input);

  expect(placed.applied).toBe(true);
  expect(snapshot().queue.map((row) => row.bead_id)).toEqual(['UI-a']);
  expect(snapshot().admission['UI-a']).toMatchObject({
    reason: 'gh_transient'
  });
});

test('clears a prior refusal when the placement is admitted', async () => {
  getWorkerRuntime().queueStore.recordAdmission(WS, {
    bead_id: 'UI-a',
    reason: 'worker_ineligible'
  });
  state.fanout_calls = [];

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    expected_revision: snapshot().revision
  });

  expect(outcome.applied).toBe(true);
  expect(snapshot().admission).toEqual({});
  expect(state.fanout_calls).toHaveLength(1);
  expect(state.fanout_calls[0].queue.revision).toBe(snapshot().revision);
  expect(state.fanout_calls[0].queue.admission).toEqual({});
});

test('replaces the refusal with a non-blocking stale mark when the pass was stale', async () => {
  __setUnattachedAdmissionCheckForTest(async () => ({
    ok: true,
    stale: { receipt_sha: 'a'.repeat(40) }
  }));

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    lane: 's1',
    expected_revision: 0
  });

  expect(outcome).toMatchObject({ applied: true, lane: 's1', index: 0 });
  expect(snapshot().admission['UI-a']).toMatchObject({
    reason: 'spec_review_stale',
    stale: true
  });
  expect(state.fanout_calls).toHaveLength(1);
  expect(state.fanout_calls[0].queue.revision).toBe(snapshot().revision);
  expect(state.fanout_calls[0].queue.admission['UI-a']).toMatchObject({
    reason: 'spec_review_stale',
    stale: true
  });
});

test('reports a conflict and fans nothing out on a stale revision', async () => {
  await placeBeadInQueue(WS, { bead_id: 'UI-a', expected_revision: 0 });
  state.fanout_calls = [];
  const before = snapshot().revision;

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-b',
    request_origin: { source: 'ui_placement' },
    expected_revision: 0
  });

  expect(outcome).toMatchObject({ applied: false, conflict: true });
  expect(outcome.reason).toBeUndefined();
  expect(snapshot().revision).toBe(before);
  expect(snapshot().request_origins).toEqual({});
  expect(state.fanout_calls).toEqual([]);
});

test('reports rejected when the store refuses a lane beyond the configured count', async () => {
  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    request_origin: { source: 'ui_placement' },
    lane: 's5',
    expected_revision: 0
  });

  expect(outcome).toMatchObject({
    applied: false,
    conflict: false,
    reason: 'rejected'
  });
  expect(snapshot().request_origins).toEqual({});
  expect(state.fanout_calls).toEqual([]);
});

test('opens the requested serial lane for a single automatic placement', async () => {
  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    auto_position: true,
    lane: 's2',
    index: 0,
    expected_revision: 0
  });

  expect(outcome).toMatchObject({
    applied: true,
    lane: 's2',
    index: 0,
    positions: [{ bead_id: 'UI-a', lane: 's2', index: 0, source: 'specified' }],
    queue: { revision: 1, serial_lane_count: 2 }
  });
});

test('opens the requested serial lane for an automatic bundle at its first seat', async () => {
  const outcome = await placeBundleInQueue(WS, {
    auto_position: true,
    lane: 's2',
    index: 0,
    expected_revision: 0,
    binds: [],
    steps: ['UI-b', 'UI-a'].map((bead_id, index) => ({ bead_id, index }))
  });

  expect(outcome).toMatchObject({
    applied: true,
    positions: [
      { bead_id: 'UI-b', lane: 's2', index: 0 },
      { bead_id: 'UI-a', lane: 's2', index: 1 }
    ],
    queue: { revision: 1, serial_lane_count: 2 }
  });
});

test('opens every serial lane up to s5 for an automatic bundle', async () => {
  const outcome = await placeBundleInQueue(WS, {
    auto_position: true,
    lane: 's5',
    expected_revision: 0,
    binds: [],
    steps: ['UI-b', 'UI-a'].map((bead_id, index) => ({ bead_id, index }))
  });
  __resetWorkerRuntimeForTest();

  expect(outcome).toMatchObject({ applied: true, queue: { revision: 1 } });
  expect(snapshot()).toMatchObject({
    serial_lane_count: 5,
    serial_lanes: [
      { id: 's1', entries: [] },
      { id: 's2', entries: [] },
      { id: 's3', entries: [] },
      { id: 's4', entries: [] },
      { id: 's5', entries: [{ bead_id: 'UI-b' }, { bead_id: 'UI-a' }] }
    ]
  });
});

test.each([
  { lane: 's6', index: 0 },
  { lane: 's2', index: 1 }
])(
  'refuses an automatic placement at $lane index $index without opening a lane',
  async ({ lane, index }) => {
    const request = { auto_position: true, lane, index, expected_revision: 0 };

    const single = await placeBeadInQueue(WS, { ...request, bead_id: 'UI-a' });
    const bundle = await placeBundleInQueue(WS, {
      ...request,
      binds: [],
      steps: [{ bead_id: 'UI-a', index: 0 }]
    });

    expect([single, bundle]).toEqual(
      Array(2).fill(
        expect.objectContaining({ applied: false, reason: 'lane_invalid' })
      )
    );
    expect(snapshot()).toMatchObject({ revision: 0, serial_lane_count: 1 });
  }
);

test('returns the existing seat when an automatic lane request is sent again', async () => {
  const request = {
    bead_id: 'UI-a',
    auto_position: true,
    lane: 's2',
    index: 0,
    expected_revision: 0
  };
  await placeBeadInQueue(WS, request);

  const repeated = await placeBeadInQueue(WS, request);

  expect(repeated).toMatchObject({
    applied: true,
    positions: [{ lane: 's2', index: 0, source: 'reused' }],
    queue: { revision: 1, serial_lane_count: 2 }
  });
});

test('rejects the second of two automatic requests that open the same lane', async () => {
  const request = {
    auto_position: true,
    lane: 's2',
    index: 0,
    expected_revision: 0
  };

  const [first, second] = await Promise.all(
    ['UI-a', 'UI-b'].map((bead_id) =>
      placeBeadInQueue(WS, { ...request, bead_id })
    )
  );

  expect(first.applied).toBe(true);
  expect(second).toMatchObject({
    applied: false,
    conflict: true,
    reason: 'selection_changed'
  });
  expect(snapshot().serial_lanes[1].entries.map((row) => row.bead_id)).toEqual([
    'UI-a'
  ]);
});

test('opens the requested serial lane for an automatic follow-up', async () => {
  const request = {
    ...parentAndRequest(),
    auto_position: true,
    lane: 's2',
    index: 0
  };
  admitFollowup();

  const outcome = await placeBeadInQueue(WS, request, true);

  expect(outcome).toMatchObject({
    applied: true,
    lane: 's2',
    index: 0,
    queue: { serial_lane_count: 2 }
  });
});

test('opens the lane of a pending automatic follow-up only when it is seated after a restart', async () => {
  const request = {
    ...parentAndRequest(),
    auto_position: true,
    lane: 's2',
    index: 0
  };
  __setUnattachedAdmissionCheckForTest(
    vi
      .fn()
      .mockResolvedValueOnce({ ok: true, issue: followupIssue() })
      .mockResolvedValue({ ok: false, reason: 'bd_snapshot_failed' })
  );
  await placeBeadInQueue(WS, request, true);
  const pending = snapshot();
  __resetWorkerRuntimeForTest();
  admitFollowup();

  await recoverSubmittedPlacements(WS);

  expect(pending).toMatchObject({
    serial_lane_count: 1,
    followup_requests: { 'UI-child': { state: 'pending' } }
  });
  expect(snapshot()).toMatchObject({
    serial_lane_count: 2,
    serial_lanes: [{ entries: [] }, { entries: [{ bead_id: 'UI-child' }] }],
    followup_requests: { 'UI-child': { state: 'consumed' } }
  });
});

/**
 * Hold `s1` with a running bead that waits for `blocker`.
 *
 * @param {string} blocker
 */
function holdSerialLane(blocker) {
  getWorkerRuntime().queueStore.appendAttempt(WS, {
    expected_revision: snapshot().revision,
    attempt: {
      bead_id: 'UI-held',
      attempt_id: 'held',
      status: 'running',
      serial_lane_id: 's1'
    }
  });
  bd.run.mockImplementation(async (family) =>
    family === 'list'
      ? {
          ok: true,
          data: [
            {
              id: 'UI-held',
              status: 'open',
              dependencies: [{ type: 'blocks', depends_on_id: blocker }]
            },
            { id: blocker, status: 'open' }
          ]
        }
      : { ok: false }
  );
}

test('names the wait that refused a single seat', async () => {
  holdSerialLane('UI-a');
  const before = snapshot();

  const outcome = await placeBeadInQueue(WS, {
    bead_id: 'UI-a',
    lane: 's1',
    expected_revision: before.revision
  });

  expect(outcome).toMatchObject({
    applied: false,
    conflict: false,
    reason: 'dependency_conflict'
  });
  expect(snapshot()).toEqual(before);
});

test('names the wait that refused a bundle', async () => {
  holdSerialLane('UI-a');
  const before = snapshot();

  const outcome = await placeBundleInQueue(WS, {
    lane: 's1',
    binds: [],
    steps: [
      { bead_id: 'UI-a', index: 0 },
      { bead_id: 'UI-b', index: 1 }
    ],
    expected_revision: before.revision
  });

  expect(outcome).toMatchObject({
    applied: false,
    reason: 'dependency_conflict'
  });
  expect(snapshot()).toEqual(before);
});

test('closes a submitted follow-up whose lane now waits for it', async () => {
  await interruptedRequest();
  admitFollowup();
  holdSerialLane('UI-child');

  await recoverSubmittedPlacements(WS);

  expect(snapshot()).toMatchObject({
    serial_lanes: [{ entries: [] }],
    followup_requests: { 'UI-child': { state: 'changed' } }
  });
});

test('places an interrupted request once and asks nobody to queue it while the setting goes off', async () => {
  await interruptedRequest();
  const store = getWorkerRuntime().queueStore;
  const blockers = [{ id: 'UI-child', rig: null, status: 'open' }];
  store.updateAttempt(WS, {
    attempt_id: 'parent',
    patch: {
      transport: 'hub',
      continuity: {
        phase: 'waiting',
        slot: false,
        wait: 'prerequisite',
        stop_id: 'stop'
      },
      prerequisite_wait: { stop_id: 'stop', blockers }
    }
  });
  const conversationConfirm = vi.fn(async () => true);
  const authoring = createSpecAuthoring(
    /** @type {any} */ ({
      store,
      launcher: { listPanes: async () => ({ ok: true, rows: [] }) },
      notifier: { conversationConfirm },
      readIssue: async () => followupIssue(),
      readFollowupPlacement: async () => false,
      listRoots: () => [WS]
    })
  );

  await authoring.observe({ workspace: WS, blockers });
  const during = snapshot().followup_requests['UI-child'].state;
  admitFollowup();
  await recoverSubmittedPlacements(WS);
  await recoverSubmittedPlacements(WS);
  await authoring.observe({ workspace: WS, blockers });

  expect(during).toBe('pending');
  expect(snapshot().serial_lanes[0].entries).toHaveLength(1);
  expect(conversationConfirm).not.toHaveBeenCalled();
});
