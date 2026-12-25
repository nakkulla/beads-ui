import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { createBeadTimeline } from './bead-timeline.js';
import { createHistoryFeed } from './history-feed.js';
import { createNotifier } from './notify.js';
import { createQueueStore } from './queue-store.js';
import {
  beadTimelinePath,
  historyFeedPath,
  workspaceSlug
} from './state-paths.js';

const ROOT = '/workspace/example';
const ORIGINAL = 'UI-1';
const FIX = 'UI-2';
const PR = 'https://github.com/example/project/pull/1';
const SHA = 'a'.repeat(40);
const DIRECT = /** @type {const} */ ({ source: 'ui_placement' });
const START = {
  bead_id: ORIGINAL,
  attempt_id: 'run-1',
  kind: 'dispatched',
  seq: 'dispatch',
  summary: 'start'
};
const options = { workspace_root: ROOT, now: () => 100 };

/**
 * Write a timeline without the feed, as an older server left it.
 *
 * @param {string} bead_id
 * @param {string} kind
 * @param {string[]} ids
 */
function oldTimeline(bead_id, kind, ids) {
  const file = beadTimelinePath(ROOT, bead_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = ids.map((id) => ({
    event_id: `${kind}:${bead_id}:${id}`,
    at: 10,
    bead_id,
    kind,
    summary: 'old'
  }));
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
}

/** @param {number} count */
function manyBeads(count) {
  for (let i = 0; i < count; i++) {
    oldTimeline('UI-many' + i, 'dispatched', ['one']);
  }
}

/** @param {ReturnType<typeof createHistoryFeed>} feed */
function recoveryPending(feed) {
  const page = feed.read({ limit: 500 });
  return 'recovery_pending' in page && page.recovery_pending;
}

beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'history-feed-'));
  vi.stubEnv('XDG_STATE_HOME', home);
  return () => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  };
});

test.each([
  {
    kind: 'notice_request',
    state: 'pending',
    human_action: 'review',
    remaining: 'response'
  },
  {
    kind: 'notice_owner',
    state: 'worker',
    human_action: null,
    remaining: null
  },
  {
    kind: 'notice_closed',
    state: 'resolved',
    human_action: null,
    remaining: null
  }
])(
  'projects only safe notice fields for $kind across reloads',
  ({ kind, state, human_action, remaining }) => {
    const notice_key = 'notice:UI-1:0123456789abcdef';
    const fact = {
      kind,
      state,
      source_event_id: `${kind}:${notice_key}`,
      bead_id: ORIGINAL,
      reason: 'needs_human',
      refs: { notice_key, title: 'private title' },
      input: { title: 'private title', tmux_session: 'private session' },
      title: 'private title'
    };

    createHistoryFeed(options).append(fact);
    const { events } = createHistoryFeed(options).read();

    expect(events).toMatchObject([
      {
        kind,
        state,
        reason: 'needs_human',
        human_action,
        remaining,
        refs: { notice_key }
      }
    ]);
    expect(fs.readFileSync(historyFeedPath(ROOT), 'utf8')).not.toMatch(
      /private|title|input/
    );
  }
);

test.each([undefined, {}, { notice_key: 'not a key' }])(
  'records no closed notice without its number and keeps the page whole (%j)',
  (refs) => {
    const feed = createHistoryFeed(options);
    const fact = {
      kind: 'notice_closed',
      state: 'resolved',
      reason: 'retried',
      source_event_id: 'notice_closed:unnumbered',
      bead_id: ORIGINAL,
      refs
    };

    const appended = feed.append(fact);
    feed.record(fact);

    expect(appended).toEqual({ ok: false, reason: 'invalid' });
    expect(feed.read()).toMatchObject({ events: [], loss: false });
  }
);

function fixture() {
  let at = 100;
  const now = () => ++at;
  const store = createQueueStore({ now });
  const snapshot = () => store.snapshot(ROOT);
  const feed = createHistoryFeed({ ...options, now, snapshot });
  store.useTimeline(ROOT, feed.timeline);
  const notify = feed.withNotifier(createNotifier({ getConfig: () => ({}) }));
  /**
   * @param {string} bead_id
   * @param {string} attempt_id
   * @param {string|null} [resumed_from]
   */
  function start(bead_id, attempt_id, resumed_from = null) {
    store.appendAttempt(ROOT, {
      expected_revision: snapshot().revision,
      attempt: {
        bead_id,
        attempt_id,
        status: 'running',
        started_at: now(),
        resumed_from
      }
    });
    feed.timeline.append({
      ...START,
      bead_id,
      attempt_id,
      seq: resumed_from ? 'resume' : 'dispatch'
    });
  }
  /**
   * @param {'verify'|'deploy'} kind
   * @param {string} bead_id
   */
  function succeed(kind, bead_id) {
    const operation_id = kind + '-op';
    const attempt_id = kind + '-run';
    store.ensureRepoOperation(ROOT, {
      operation_id,
      attempt_id,
      repo_id: ROOT,
      kind,
      subjects: [{ bead_id, merged_sha: SHA }],
      effective_base_sha: SHA,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: SHA
    });
    store.settleRepoOperation(ROOT, {
      operation_id,
      attempt_id,
      exit_code: 0,
      signal: null
    });
  }
  return { feed, store, notify, start, succeed };
}

test('delivers a repair, resumed verification and final delivery once across page boundaries', async () => {
  const { feed, store, notify, start, succeed } = fixture();
  store.place(ROOT, {
    bead_id: ORIGINAL,
    expected_revision: 0,
    request_origin: DIRECT
  });
  start(ORIGINAL, 'run-1');
  feed.timeline.append({
    ...START,
    kind: 'attempt_failed',
    seq: 'failed',
    code: 'script_failed'
  });
  store.recordFixWait(ROOT, ORIGINAL, {
    bead_id: FIX,
    rig: ROOT,
    entered_at: 110,
    failure_identity: 'failure-1',
    state: 'waiting',
    chain_head: null,
    attempt_id: 'run-1',
    exhausted_reason: null,
    used_identities: []
  });
  start(FIX, 'fix-1');
  store.moveToDone(ROOT, {
    bead_id: FIX,
    attempt_id: 'fix-1',
    patch: { status: 'done', finished_at: 120 }
  });
  start(ORIGINAL, 'run-2', 'run-1');
  succeed('verify', ORIGINAL);
  store.moveToPrWait(ROOT, {
    bead_id: ORIGINAL,
    attempt_id: 'run-2',
    patch: { status: 'done', finished_at: 130 }
  });
  await notify.prWaitEntered({ bead_id: ORIGINAL, pr_url: PR });
  store.setCleanupCursor(ROOT, {
    bead_id: ORIGINAL,
    cursor: 'base_containment',
    merge_sha: SHA,
    pr_url: PR
  });
  succeed('deploy', ORIGINAL);

  const first = feed.read({ limit: 3 });
  store.moveToDone(ROOT, { bead_id: ORIGINAL });
  const second = createHistoryFeed(options).read({ after: first.next_cursor });
  const events = [...first.events, ...second.events].filter(
    (e) => !['session_ended', 'observation_missing'].includes(e.kind)
  );

  expect(first.has_more).toBe(true);
  expect(events.map((e) => [e.kind, e.bead_id])).toEqual([
    ['dispatched', ORIGINAL],
    ['attempt_failed', ORIGINAL],
    ['dispatched', FIX],
    ['completed', FIX],
    ['dispatched', ORIGINAL],
    ['verify_succeeded', ORIGINAL],
    ['pr_wait', ORIGINAL],
    ['merged', ORIGINAL],
    ['deploy_succeeded', ORIGINAL],
    ['completed', ORIGINAL]
  ]);
  expect(events[2].refs.related_bead_id).toBe(ORIGINAL);
  expect(events[3].refs.related_bead_id).toBe(ORIGINAL);
  expect(events[4].parent_attempt_id).toBe('run-1');
  expect(events[6].refs.pr_url).toBe(PR);
  expect(events.filter((event) => event.final_notice)).toEqual([events[9]]);
  for (const event of events) {
    expect(event.request_origin).toEqual(
      event.bead_id === ORIGINAL ? { ...DIRECT, at: 101 } : null
    );
  }
  expect(
    createQueueStore()
      .snapshot(ROOT)
      .done.find((row) => row.bead_id === ORIGINAL)?.request_origin
  ).toEqual({ ...DIRECT, at: 101 });
  expect(second.has_more).toBe(false);
});

test('keeps direct evidence off earlier events including late recovery', () => {
  const { feed, store, start } = fixture();
  start(ORIGINAL, 'run-1');
  store.place(ROOT, {
    bead_id: ORIGINAL,
    expected_revision: store.snapshot(ROOT).revision,
    request_origin: DIRECT
  });
  createBeadTimeline(options).append({
    ...START,
    kind: 'attempt_failed',
    seq: 'late',
    at: 90
  });
  start(ORIGINAL, 'run-2', 'run-1');
  store.moveToDone(ROOT, {
    bead_id: ORIGINAL,
    attempt_id: 'run-2',
    patch: { status: 'done', done_kind: 'refuted' }
  });
  feed.reconcile();

  const events = createHistoryFeed(options).read().events;

  expect(events.filter((e) => e.attempt_id === 'run-1')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'dispatched',
        request_origin: null,
        final_notice: false
      }),
      expect.objectContaining({
        kind: 'attempt_failed',
        request_origin: null,
        final_notice: false
      })
    ])
  );
  expect(events.filter((e) => e.final_notice)).toMatchObject([
    {
      kind: 'no_change',
      reason: 'refuted',
      request_origin: { source: 'ui_placement' }
    }
  ]);
});

test('reserves final notice through verification, deployment, parking and session exit', () => {
  const { feed, store, start } = fixture();
  store.place(ROOT, {
    bead_id: ORIGINAL,
    expected_revision: 0,
    request_origin: DIRECT
  });
  start(ORIGINAL, 'run-1');
  const attempt_id = 'run-1';
  feed.timeline.append({
    ...START,
    kind: 'session_ended',
    seq: 'exit',
    summary: '완료'
  });
  feed.timeline.append({ ...START, kind: 'attempt_retry', seq: 'retry' });
  store.updateAttempt(ROOT, { attempt_id, patch: { status: 'parked' } });
  store.updateAttempt(ROOT, {
    attempt_id,
    patch: {
      status: 'waiting',
      cause: 'condition_wait',
      quickfix_landing: {
        cursor: 'repo_operations',
        head_sha: SHA,
        reason: null,
        deploy_wait: {
          repo: ROOT,
          bead_id: ORIGINAL,
          attempt_id,
          target_base: 'main',
          merged_sha: SHA,
          operation_id: 'deploy-op',
          state: 'queued',
          started_at: null
        }
      }
    }
  });

  const { events } = feed.read();

  expect(events.map((e) => e.kind)).toEqual(
    expect.arrayContaining([
      'session_ended',
      'attempt_retry',
      'awaiting_user',
      'waiting',
      'deploy_wait'
    ])
  );
  expect(events.some((e) => e.kind === 'completed')).toBe(false);
  expect(
    events.every(
      (e) =>
        e.final_notice === false && e.request_origin?.source === 'ui_placement'
    )
  ).toBe(true);
});

test('keeps a verify that never got a seat waiting for a person', () => {
  const { feed, store } = fixture();
  store.ensureRepoOperation(ROOT, {
    operation_id: 'held-verify',
    attempt_id: 'held-verify',
    repo_id: ROOT,
    kind: 'verify',
    subjects: [{ bead_id: ORIGINAL, merged_sha: SHA }],
    effective_base_sha: SHA,
    target_base: 'main',
    script_mode: '100755',
    script_blob_sha: SHA
  });
  store.startRepoOperation(ROOT, {
    operation_id: 'held-verify',
    attempt_id: 'held-verify',
    process_identity: { pid: 2, pgid: 2, started_at: 2 },
    log_path: '/logs/held-verify.log'
  });

  store.holdRepoOperationForSeat(ROOT, {
    operation_id: 'held-verify',
    attempt_id: 'held-verify',
    log_digest: null,
    finished_at: 9
  });

  expect(feed.read().events).toContainEqual(
    expect.objectContaining({
      bead_id: ORIGINAL,
      state: 'waiting',
      reason: 'seat_wait_expired'
    })
  );
});

test.each([true, false])(
  'summarizes merged cleanup with direct evidence %s',
  (direct) => {
    const { store, start } = fixture();
    const bead_id = ORIGINAL;
    store.place(ROOT, {
      bead_id,
      expected_revision: 0,
      request_origin: direct ? DIRECT : undefined
    });
    start(bead_id, 'run-1');
    store.moveToPrWait(ROOT, {
      bead_id,
      attempt_id: 'run-1',
      patch: { status: 'done', finished_at: 115 }
    });
    store.setCleanupCursor(ROOT, {
      bead_id,
      cursor: 'base_containment',
      merge_sha: SHA
    });
    store.recordCleanupFailure(ROOT, {
      bead_id,
      step: 'base_containment',
      reason: 'stopped'
    });

    store.forceSettlePrWait(ROOT, { bead_id, merge_sha: SHA });
    const restarted = createQueueStore();
    const origin = direct ? { ...DIRECT, at: 101 } : null;

    expect(restarted.snapshot(ROOT).done[0].request_origin).toEqual(origin);
    restarted.pruneDoneBefore(ROOT, { before: 1000 });
    expect(restarted.snapshot(ROOT).request_origins).toEqual({});
    expect(createHistoryFeed(options).read().events.at(-1)).toMatchObject({
      kind: 'settled',
      reason: 'merged_without_cleanup',
      request_origin: origin,
      final_notice: direct
    });
  }
);

test.each(['stopped', 'discarded'])(
  'distinguishes a retained %s attempt from a final lane exit',
  (status) => {
    const { store, start } = fixture();
    const bead_id = ORIGINAL;
    store.place(ROOT, {
      bead_id,
      lane: 's1',
      expected_revision: 0,
      request_origin: DIRECT
    });
    for (const attempt_id of ['first', 'second']) {
      start(bead_id, attempt_id);
      store.discardAttempt(ROOT, {
        bead_id,
        attempt_id,
        preserve_waiting: attempt_id === 'first',
        patch: { status, cause: null, finished_at: 150 }
      });
    }

    const kind = status === 'stopped' ? 'cancelled' : 'discarded';
    const events = createHistoryFeed(options)
      .read()
      .events.filter((e) => e.kind === kind);

    expect(events).toMatchObject([
      {
        attempt_id: 'first',
        request_origin: { ...DIRECT, at: 101 },
        final_notice: false
      },
      {
        attempt_id: 'second',
        request_origin: { ...DIRECT, at: 101 },
        final_notice: true
      }
    ]);
    expect(store.snapshot(ROOT).request_origins).toEqual({});
  }
);

test.each([true, false])(
  'keeps the discard summary after removing a seat with direct evidence %s',
  (direct) => {
    const { store } = fixture();
    const bead_id = ORIGINAL;
    const operation_id = 'discard-1';
    store.place(ROOT, {
      bead_id,
      expected_revision: 0,
      request_origin: direct ? DIRECT : undefined
    });
    store.createDiscardOperation(ROOT, {
      expected_revision: 1,
      operation: { bead_id, operation_id, source_snapshot: {} }
    });

    store.completeDiscardOperation(ROOT, {
      operation_id,
      expected_phase: 'requested'
    });

    expect(createHistoryFeed(options).read().events).toMatchObject([
      {
        kind: 'discarded',
        final_notice: direct,
        request_origin: direct ? { ...DIRECT, at: 101 } : null
      }
    ]);
    expect(store.snapshot(ROOT).request_origins).toEqual({});
  }
);

test('distinguishes a repeated failure and new ending from replay of the same transition', () => {
  const { feed, store, start } = fixture();
  for (const attempt_id of ['first', 'next']) {
    start(ORIGINAL, attempt_id);
    const failure = {
      ...START,
      attempt_id,
      kind: 'attempt_failed',
      seq: 'failed'
    };
    feed.timeline.append(failure);
    feed.timeline.append(failure);
    store.moveToDone(ROOT, {
      bead_id: ORIGINAL,
      attempt_id,
      patch: { status: 'done', done_kind: 'no_delta' }
    });
  }

  const { events } = feed.read();

  expect(
    events
      .filter((e) => e.kind === 'attempt_failed')
      .map((e) => e.source_event_id)
  ).toEqual(['attempt_failed:first:failed', 'attempt_failed:next:failed']);
  expect(
    events
      .filter((e) => e.kind === 'no_change')
      .map((e) => [e.attempt_id, e.reason])
  ).toEqual([
    ['first', 'no_delta'],
    ['next', 'no_delta']
  ]);
  expect(events.some((e) => e.kind === 'completed')).toBe(false);
  expect(events.every((e) => e.final_notice === false)).toBe(true);
});

test('identifies a repository-only operation by its own id', () => {
  const { feed, succeed } = fixture();

  succeed('deploy', 'manual');

  expect(feed.read().events).toMatchObject([
    { bead_id: null, operation: 'deploy-op', kind: 'deploy_succeeded' }
  ]);
});

test('recovers a missed append and a late timeline fact without moving the old cursor', () => {
  const feed = createHistoryFeed(options);
  feed.timeline.append(START);
  const broken = createHistoryFeed({
    ...options,
    fs: {
      ...fs,
      /** @returns {never} */
      writeSync() {
        throw new Error('disk full');
      }
    }
  });
  const failure = broken.timeline.append({
    ...START,
    kind: 'attempt_failed',
    seq: 'failed',
    at: 120
  });
  const recovered = createHistoryFeed(options);

  recovered.reconcile();
  createBeadTimeline(options).append({
    ...START,
    bead_id: FIX,
    attempt_id: 'other',
    at: 10
  });
  recovered.reconcile();
  recovered.reconcile();

  expect(failure.ok).toBe(true);
  expect(recovered.read({ after: 1 })).toMatchObject({
    next_cursor: 3,
    events: [
      { seq: 2, kind: 'attempt_failed', at: 120 },
      { seq: 3, bead_id: FIX, at: 10 }
    ]
  });
});

test('keeps recovery finished after the first full pass over a large workspace', () => {
  manyBeads(30);
  const feed = createHistoryFeed(options);

  const pending = [1, 2, 3, 4].map(() => recoveryPending(feed));

  expect(pending).toEqual([true, false, false, false]);
});

test('reports unfinished recovery when a later pass stops at its limit', () => {
  const feed = createHistoryFeed(options);
  const before = recoveryPending(feed);
  oldTimeline(
    FIX,
    'dispatched',
    Array.from({ length: 150 }, (_, i) => 'late' + i)
  );

  const after = [recoveryPending(feed), recoveryPending(feed)];

  expect([before, ...after]).toEqual([false, true, false]);
  expect(feed.lastSeq()).toBe(150);
});

test('starts recovery over when the journal is read again', () => {
  manyBeads(30);
  const feed = createHistoryFeed(options);
  recoveryPending(feed);
  const finished = recoveryPending(feed);
  fs.utimesSync(historyFeedPath(ROOT), 1, 1);

  const reread = [recoveryPending(feed), recoveryPending(feed)];

  expect([finished, ...reread]).toEqual([false, true, false]);
});

test('finishes the whole first pass in one recovery', async () => {
  manyBeads(60);
  const feed = createHistoryFeed(options);

  await feed.recover();

  expect(recoveryPending(feed)).toBe(false);
  expect(feed.lastSeq()).toBe(60);
});

test('leaves recovery to the next check while someone else keeps changing the journal', async () => {
  manyBeads(60);
  const feed = createHistoryFeed(options);
  feed.append({ source_event_id: 'own', bead_id: ORIGINAL, kind: 'waiting' });
  let at = 1;
  const original = fs.statSync;
  const changing = vi
    .spyOn(fs, 'statSync')
    .mockImplementation((file, stat_options) => {
      const stat = /** @type {any} */ (original(file, stat_options));
      return file === historyFeedPath(ROOT) && stat
        ? { ino: stat.ino, size: stat.size, mtimeMs: at++ }
        : stat;
    });

  await feed.recover();
  changing.mockRestore();

  expect(recoveryPending(feed)).toBe(true);
});

test('recovers an older manual operation from the id in its event', () => {
  oldTimeline('manual', 'operation_failed', ['op-1']);

  const page = createHistoryFeed(options).read();

  expect(page).toMatchObject({
    loss: false,
    events: [{ kind: 'operation_failed', bead_id: null, operation: 'op-1' }]
  });
});

test('reports loss for a manual operation that names no usable id', () => {
  oldTimeline('manual', 'operation_failed', ['not an id']);

  const page = createHistoryFeed(options).read();

  expect(page).toMatchObject({ loss: true, events: [] });
});

test('reports a missing interval and resumes on a fresh line after a torn write', () => {
  const feed = createHistoryFeed(options);
  for (const seq of [1, 2, 3]) {
    feed.append({
      source_event_id: 'event-' + seq,
      bead_id: ORIGINAL,
      kind: 'queue_hold'
    });
  }
  const file = historyFeedPath(ROOT);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, [lines[0], lines[2], '{'].join('\n'));

  const restarted = createHistoryFeed(options);
  restarted.append({
    source_event_id: 'event-4',
    bead_id: ORIGINAL,
    kind: 'queue_resume'
  });

  expect(createHistoryFeed(options).read({ after: 1 })).toMatchObject({
    gaps: [{ from: 2, to: 2 }],
    events: [{ seq: 3 }, { seq: 4 }],
    next_cursor: 4,
    loss: true
  });
});

test('signals a lost journal before a rebuild can mask a stale cursor', () => {
  const feed = createHistoryFeed(options);
  feed.timeline.append(START);
  fs.unlinkSync(historyFeedPath(ROOT));

  const result = feed.read({ after: 1 });

  expect(result).toMatchObject({ reset: true, next_cursor: 0 });
});

test('keeps private timeline text out of both storage and responses', () => {
  const feed = createHistoryFeed(options);
  const secret = '/private/example';
  feed.timeline.append({
    ...START,
    kind: 'guard_denied',
    seq: secret,
    summary: secret,
    command: secret,
    account: secret,
    reason: secret,
    detail: secret,
    log_path: secret
  });

  const page = feed.read();

  expect(page.events).toMatchObject([
    {
      workspace: workspaceSlug(ROOT),
      version: 1,
      request_origin: null,
      reason: null
    }
  ]);
  expect(
    JSON.stringify(page) + fs.readFileSync(historyFeedPath(ROOT), 'utf8')
  ).not.toContain(secret);
});
