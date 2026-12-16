import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { createBeadTimeline } from './bead-timeline.js';
import { createHistoryFeed } from './history-feed.js';
import { createNotifier } from './notify.js';
import { createQueueStore } from './queue-store.js';
import { historyFeedPath, workspaceSlug } from './state-paths.js';

const ROOT = '/workspace/example';
const ORIGINAL = 'UI-1';
const FIX = 'UI-2';
const PR = 'https://github.com/example/project/pull/1';
const SHA = 'a'.repeat(40);
const START = {
  bead_id: ORIGINAL,
  attempt_id: 'run-1',
  kind: 'dispatched',
  seq: 'dispatch',
  summary: 'start'
};
const options = { workspace_root: ROOT, now: () => 100 };

beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'history-feed-'));
  vi.stubEnv('XDG_STATE_HOME', home);
  return () => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  };
});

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
  expect(second.has_more).toBe(false);
});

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
