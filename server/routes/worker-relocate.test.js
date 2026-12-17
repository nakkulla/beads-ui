import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __resetWorkerAttachmentsForTest,
  __setUnattachedAdmissionCheckForTest
} from '../worker/attach.js';
import { activeLaneLineages, createQueueStore } from '../worker/queue-store.js';
import { __resetWorkerRuntimeForTest } from '../worker/runtime.js';
import { resumeSerialLane } from '../worker/scheduler.js';
import { relocationFixture } from './relocation-fixture.js';

vi.mock('../bd.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runBdJsonProjected: async () => ({
    ok: false,
    error: { code: 'bd_exit_error' }
  })
}));

let root = '';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-relocate-'));
  vi.stubEnv('XDG_STATE_HOME', root);
  __resetWorkerRuntimeForTest();
  __setUnattachedAdmissionCheckForTest(async (_ws, id) => ({
    ok: id !== 'UI-no',
    ...(id === 'UI-no'
      ? { reason: /** @type {const} */ ('awaiting_user') }
      : {}),
    issue: {
      id,
      status: 'open',
      dependencies:
        id === 'UI-d' ? [{ id: 'UI-b', dependency_type: 'blocks' }] : []
    }
  }));
});
afterEach(() => {
  __resetWorkerAttachmentsForTest();
  __resetWorkerRuntimeForTest();
  vi.unstubAllEnvs();
  removeTempDir(root);
});

/** @param {string} bead_id */
const entry = (bead_id) => ({ bead_id, added_at: 123 });
/** @param {string} bead_id
 * @param {string} lane
 * @param {number} index */
const waiting = (bead_id, lane, index) => ({
  bead_id,
  from: 'waiting',
  lane,
  index
});
const a = {
  bead_id: 'UI-a',
  from: 'running',
  lane: 'parallel',
  attempt_id: 'a1'
};
const attempt = {
  bead_id: 'UI-a',
  attempt_id: 'a1',
  status: 'running',
  control: { kind: 'pause', phase: 'requested', requested_at: 10 }
};
const b = waiting('UI-b', 's1', 0);
const c = waiting('UI-c', 's1', 1);
const d = { bead_id: 'UI-d', from: 'new' };
const initial = {
  revision: 7,
  serial_lane_count: 2,
  queue: [entry('UI-a'), entry('UI-p')],
  serial_lanes: [{ id: 's1', entries: [entry('UI-b'), entry('UI-c')] }],
  attempts: { a1: attempt }
};

test('relocates waiting members atomically', async () => {
  const { post, request, snapshot, store } = relocationFixture(root, initial);
  store.acceptFollowup(root, {
    bead_id: 'UI-b',
    source_id: 'UI-a',
    lane: 's2',
    expected_revision: 7,
    digest: 'a'.repeat(64),
    blockers: [],
    prior_attempt_ids: [],
    blocks_edges: []
  });
  const before = snapshot();
  const move = { lane: 'parallel', members: [c, b, d], index: 1 };

  for (const [patch, reason] of /** @type {const} */ ([
    [{ members: [c, c] }, 'bad_request'],
    [{ members: [b, { ...d, bead_id: 'UI-no' }] }, 'awaiting_user'],
    [{ members: [d, b], lane: 's2', index: 0 }, 'dependency_conflict'],
    [
      { shared_spec_version: 1, shared_spec_revision: 'stale' },
      'shared_spec_version'
    ],
    [{ index: 2 }, 'index_invalid'],
    [{ members: [{ ...b, index: 1 }] }, 'source_changed']
  ])) {
    expect(await post({ ...move, ...patch })).toMatchObject({
      applied: false,
      reason
    });
    expect(snapshot()).toEqual(before);
  }
  expect(
    (
      await request({
        ...move,
        root_dir: root,
        expected_revision: 8,
        automatic: true
      })
    ).code
  ).toBe(400);
  const applied = await post(move);

  expect(applied).toMatchObject({
    applied: true,
    revision: before.revision + 1,
    placements: { 'UI-d': { state: 'waiting', index: 3, lane: 'parallel' } }
  });
  expect(snapshot().queue.map((e) => e.bead_id)).toEqual([
    'UI-a',
    'UI-p',
    'UI-c',
    'UI-b',
    'UI-d'
  ]);
  expect(snapshot().queue[3]).toEqual(before.serial_lanes[0].entries[0]);
  expect(snapshot().followup_requests['UI-b'].state).toBe('consumed');
  expect(
    await post({
      lane: 's1',
      index: 0,
      members: [waiting('UI-b', 'parallel', 2)]
    })
  ).toMatchObject({ applied: true });
  expect(await post({ lane: 's2', index: 0, members: [b] })).toMatchObject({
    applied: true
  });
  const revision = snapshot().revision;
  expect(
    await post({ lane: 's2', index: 0, members: [waiting('UI-b', 's2', 0)] })
  ).toMatchObject({ applied: false, unchanged: true, revision });
});

test('transfers one live holder without relaunch', async () => {
  const { post, snapshot, request, store } = relocationFixture(root, {
    ...initial,
    queue: []
  });
  const original = snapshot().attempts.a1;

  expect(await post({ lane: 's1', members: [a, c], index: 0 })).toMatchObject({
    applied: true
  });
  const restored = createQueueStore().load(root);

  expect(restored.attempts.a1).toEqual({ ...original, serial_lane_id: 's1' });
  expect(activeLaneLineages(restored).get('s1')).toEqual(new Set(['UI-a']));
  expect(restored.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
    'UI-c',
    'UI-b'
  ]);
  expect(
    await post({ lane: 's2', members: [{ ...a, lane: 's1' }] })
  ).toMatchObject({ applied: true });
  expect(activeLaneLineages(snapshot()).has('s1')).toBe(false);
  expect(resumeSerialLane(snapshot(), restored.attempts.a1)).toBe('s2');
  expect((await request()).data.running).toEqual([
    { bead_id: 'UI-a', serial_lane_id: 's2' }
  ]);
  expect(
    await post({ lane: 'parallel', members: [{ ...a, lane: 's2' }] })
  ).toMatchObject({ applied: true });
  expect(activeLaneLineages(snapshot()).size).toBe(0);
  expect(resumeSerialLane(snapshot(), restored.attempts.a1)).toBeNull();
  expect(snapshot().queue).toEqual([]);
  expect(await post({ lane: 's1', members: [a] })).toMatchObject({
    applied: true
  });
  expect(Object.keys(snapshot().attempts)).toEqual(['a1']);
  store.updateAttempt(root, { attempt_id: 'a1', patch: { status: 'paused' } });
  expect(resumeSerialLane(createQueueStore().load(root), original)).toBe('s1');
  expect(
    store.appendAttempt(root, {
      expected_revision: snapshot().revision,
      attempt: {
        bead_id: 'UI-a',
        attempt_id: 'a2',
        status: 'running',
        resumed_from: 'a1',
        serial_lane_id: resumeSerialLane(snapshot(), original)
      }
    }).ok
  ).toBe(true);
  store.moveToPrWait(root, {
    attempt_id: 'a2',
    bead_id: 'UI-a',
    patch: { status: 'done' }
  });
  expect(snapshot().pr_wait[0].serial_lane_id).toBe('s1');
  expect(activeLaneLineages(createQueueStore().load(root)).get('s1')).toEqual(
    new Set(['UI-a'])
  );
});

test('rejects concurrent holders without partial changes', async () => {
  const other = {
    bead_id: 'UI-x',
    attempt_id: 'x1',
    serial_lane_id: 's2',
    status: 'running'
  };
  const { file, post, snapshot, store } = relocationFixture(root, {
    ...initial,
    attempts: { a1: attempt, x1: other }
  });
  const before = snapshot();
  const move = { lane: 's1', members: [a, b], index: 0 };

  expect(
    await post({
      ...move,
      members: [
        a,
        { bead_id: 'UI-x', from: 'running', lane: 's2', attempt_id: 'x1' },
        b
      ]
    })
  ).toMatchObject({
    reason: 'already_running_together',
    bead_ids: ['UI-a', 'UI-x']
  });
  expect(await post({ ...move, lane: 's2' })).toMatchObject({
    reason: 'lane_occupied'
  });
  expect(await post({ ...move, expected_revision: 6 })).toMatchObject({
    conflict: true,
    revision: 7
  });
  expect(
    await post({ ...move, members: [{ ...a, attempt_id: 'old' }, b] })
  ).toMatchObject({ reason: 'source_changed' });
  const launches = store.laneLaunches(root);
  __setUnattachedAdmissionCheckForTest(async (_ws, id) => {
    launches.set('token', {
      bead_id: 'UI-c',
      lineage_id: 'UI-c',
      serial_lane_id: 's1'
    });
    return { ok: true, issue: { id, status: 'open' } };
  });
  expect(await post(move)).toMatchObject({ reason: 'lane_occupied' });
  expect(
    await post({ lane: 'parallel', members: [c], index: 0 })
  ).toMatchObject({ reason: 'lane_occupied' });
  __setUnattachedAdmissionCheckForTest(async (_ws, id) => ({
    ok: true,
    issue: { id, status: 'open' }
  }));
  launches.clear();
  fs.mkdirSync(file + '.tmp');
  expect(await post(move)).toMatchObject({
    applied: false,
    reason: 'save_failed'
  });

  expect(snapshot()).toEqual(before);
  expect(createQueueStore().load(root)).toEqual(before);
});
