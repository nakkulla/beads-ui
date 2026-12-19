import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createApp } from '../app.js';
import { registerWorkspace } from '../registry-watcher.js';
import fixture from './__fixtures__/worker-request-ref.json' with { type: 'json' };
import {
  __resetWorkerAttachmentsForTest,
  __setUnattachedAdmissionCheckForTest
} from './attach.js';
import * as authoring from './authoring-placement.js';
import { createHistoryFeed } from './history-feed.js';
import { __resetWorkerRuntimeForTest, getWorkerRuntime } from './runtime.js';

const BUNDLE = fixture.bundle.request.body;
const ROOT = BUNDLE.root_dir;
const DIRECT = {
  source: 'hermes_directive',
  ref: fixture.single.request.body.request_ref,
  at: fixture.placed_at
};

/** @type {string} */
let base_url;

beforeAll(async () => {
  registerWorkspace({ path: ROOT, database: path.join(ROOT, '.beads') });
  const host = '127.0.0.1';
  const server = createServer(
    createApp({
      host,
      port: 0,
      root_dir: ROOT,
      app_dir: path.resolve('app'),
      frontend_mode: 'live'
    })
  );
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing queue server address');
  }
  base_url = `http://${host}:${address.port}/api/worker/queue`;
  return async () => {
    server.close();
    await once(server, 'close');
  };
});

beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-request-'));
  vi.stubEnv('XDG_STATE_HOME', home);
  vi.stubEnv('HOME', home);
  vi.spyOn(Date, 'now').mockReturnValue(fixture.placed_at);
  __resetWorkerRuntimeForTest();
  __setUnattachedAdmissionCheckForTest(async () => ({ ok: true }));
  return () => {
    __resetWorkerAttachmentsForTest();
    __resetWorkerRuntimeForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeTempDir(home);
  };
});

/** @param {{endpoint:string,body:Record<string,unknown>}} request */
async function post({ endpoint, body }) {
  const response = await fetch(base_url + endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

/** @param {Record<string,unknown>} overrides */
function bundle(overrides) {
  return post({ endpoint: '/place-bundle', body: { ...BUNDLE, ...overrides } });
}

function snapshot() {
  return getWorkerRuntime().queueStore.snapshot(ROOT);
}

describe('bundle_request_origin', () => {
  test('persists only the named step at the single placement timestamp across restart', async () => {
    const store = getWorkerRuntime().queueStore;
    const result = store.appendAttempt(ROOT, {
      expected_revision: 0,
      attempt: {
        bead_id: 'UI-c',
        attempt_id: 'run-c',
        status: 'running',
        started_at: 1
      }
    });

    const response = await bundle({
      binds: ['UI-c'],
      expected_revision: result.queue.revision
    });
    __resetWorkerRuntimeForTest();
    const queue = snapshot();

    expect(response.body).toMatchObject({ applied: true });
    expect(queue.attempts['run-c'].serial_lane_id).toBe('s1');
    expect(queue.serial_lanes[0].entries).toMatchObject([
      { bead_id: 'UI-b', added_at: fixture.placed_at },
      { bead_id: 'UI-a', added_at: fixture.placed_at }
    ]);
    expect(queue.request_origins).toEqual({ 'UI-a': DIRECT });
  });

  test.each([
    { request_ref: undefined },
    { request_bead_id: undefined },
    { request_ref: null },
    { request_ref: 1 },
    { request_ref: '' },
    { request_ref: '_bad' },
    { request_ref: 'private/path' },
    { request_ref: 'a'.repeat(129) },
    { request_bead_id: 'UI-missing' },
    { steps: [...BUNDLE.steps, { bead_id: 'UI-a', index: 2 }] },
    { binds: ['UI-a'] },
    {
      auto_position: true,
      steps: undefined,
      binds: undefined,
      bead_ids: ['UI-b']
    }
  ])(
    'rejects invalid direct evidence %o without a queue change',
    async (input) => {
      const before = snapshot();

      const result = await bundle(input);

      expect(result).toEqual({
        status: 400,
        body: { ok: false, error: 'bad_request' }
      });
      expect(snapshot()).toEqual(before);
    }
  );

  test.each(['UI-a', 'UI-b'])(
    'keeps target %s through automatic seat selection and reuse',
    async (request_bead_id) => {
      const input = {
        auto_position: true,
        lane: undefined,
        binds: undefined,
        steps: undefined,
        bead_ids: ['UI-b', 'UI-a'],
        request_bead_id
      };
      const other = request_bead_id === 'UI-a' ? 'UI-b' : 'UI-a';

      const response = await bundle(input);
      const placed = snapshot();
      const replay = await bundle({
        ...input,
        request_bead_id: other,
        request_ref: 'late'
      });

      expect(response.body).toMatchObject({
        applied: true,
        positions: [{ bead_id: 'UI-b' }, { bead_id: 'UI-a' }]
      });
      expect(placed.request_origins).toEqual({ [request_bead_id]: DIRECT });
      expect(replay.body).toMatchObject({ applied: true });
      expect(snapshot()).toEqual(placed);
    }
  );
});

describe('bundle_final_notice', () => {
  test.each([fixture.single, fixture.bundle])(
    'matches the shared terminal events for $request.endpoint',
    async ({ request, events }) => {
      const response = await post(request);
      expect(response.body).toMatchObject({ applied: true });
      __resetWorkerRuntimeForTest();
      const store = getWorkerRuntime().queueStore;
      const feed = createHistoryFeed({ workspace_root: ROOT, snapshot });
      store.useTimeline(ROOT, feed.timeline);
      vi.mocked(Date.now).mockReturnValue(fixture.completed_at);
      const queue = snapshot();

      for (const { bead_id } of [
        ...queue.queue,
        ...queue.serial_lanes[0].entries
      ]) {
        expect(store.moveToDone(ROOT, { bead_id }).ok).toBe(true);
      }
      const restarted = createHistoryFeed({ workspace_root: ROOT, snapshot });

      expect(restarted.read().events).toEqual(events);
    }
  );

  test('keeps the independent request on a waiting companion and its own final notice', async () => {
    const store = getWorkerRuntime().queueStore;
    vi.mocked(Date.now).mockReturnValue(fixture.placed_at - 1000);
    const first = store.place(ROOT, {
      bead_id: 'UI-b',
      expected_revision: 0,
      request_origin: { source: 'hermes_directive', ref: 'other' }
    });
    const feed = createHistoryFeed({ workspace_root: ROOT, snapshot });
    store.useTimeline(ROOT, feed.timeline);
    vi.mocked(Date.now).mockReturnValue(fixture.placed_at);

    const result = await bundle({ expected_revision: first.queue.revision });
    store.moveToDone(ROOT, { bead_id: 'UI-b' });
    store.moveToDone(ROOT, { bead_id: 'UI-a' });

    expect(result.body).toMatchObject({ applied: true });
    expect(feed.read().events).toMatchObject([
      {
        bead_id: 'UI-b',
        request_origin: first.queue.request_origins['UI-b'],
        final_notice: true
      },
      { bead_id: 'UI-a', request_origin: DIRECT, final_notice: true }
    ]);
  });

  test.each([undefined, 'original'])(
    'preserves prior evidence (%s) while moving the target',
    async (ref) => {
      const first = getWorkerRuntime().queueStore.place(ROOT, {
        bead_id: 'UI-a',
        expected_revision: 0,
        request_origin: ref ? { source: 'hermes_directive', ref } : undefined
      });

      const result = await bundle({ expected_revision: first.queue.revision });

      expect(result.body).toMatchObject({ applied: true });
      expect(
        snapshot().serial_lanes[0].entries.map((row) => row.bead_id)
      ).toEqual(['UI-b', 'UI-a']);
      expect(snapshot().request_origins).toEqual(first.queue.request_origins);
    }
  );

  test.each([
    { input: { expected_revision: 1 }, reason: { conflict: true } },
    {
      input: { shared_spec_revision: 'other' },
      reason: { reason: 'shared_spec_version' }
    },
    { input: { binds: ['UI-c'] }, reason: { reason: 'bind_not_holdable' } },
    {
      input: { resolve_verification: {} },
      reason: { reason: 'resolve_verification_invalid' }
    }
  ])(
    'leaves no request after a refusal or conflict %j',
    async ({ input, reason }) => {
      const before = snapshot();

      const response = await bundle(input);

      expect(response.body).toMatchObject({ applied: false, ...reason });
      expect(snapshot()).toEqual(before);
    }
  );

  test('rolls back evidence when a prerequisite invalidates the final selection order', async () => {
    __setUnattachedAdmissionCheckForTest(async (_root, id) => ({
      ok: true,
      issue: {
        id,
        dependencies: id === 'UI-b' ? [{ type: 'blocks', id: 'UI-a' }] : []
      }
    }));
    const before = snapshot();

    const response = await bundle({
      auto_position: true,
      binds: undefined,
      steps: undefined,
      bead_ids: ['UI-b', 'UI-a']
    });

    expect(response.body).toMatchObject({
      applied: false,
      reason: 'selection_order_changed'
    });
    expect(snapshot()).toEqual(before);
  });

  test('keeps a legacy request without direct evidence', async () => {
    const response = await bundle({
      request_bead_id: undefined,
      request_ref: undefined,
      requested_step: { bead_id: 'UI-a', request_origin: DIRECT },
      request_origin: DIRECT,
      request_id: 'retry'
    });

    expect(response.body).toMatchObject({ applied: true });
    expect(snapshot().request_origins).toEqual({});
  });

  test('excludes verified automatic authoring even with a direct pair', async () => {
    const proof = {
      version: 'authoring-v1',
      session: 'session-1',
      target: 'UI-a',
      artifact: 'a'.repeat(40),
      decision_sha256: 'b'.repeat(64)
    };
    vi.spyOn(authoring, 'verifyAuthoringPlacement').mockResolvedValue(true);

    const result = await bundle({ authoring_verification: proof });

    expect(result.body).toMatchObject({ applied: true });
    expect(snapshot().authoring_placements['UI-a']).toEqual(proof);
    expect(snapshot().request_origins).toEqual({});
  });

  test('emits one final notice through a resumed attempt and journal replay', async () => {
    const store = getWorkerRuntime().queueStore;
    const feed = createHistoryFeed({ workspace_root: ROOT, snapshot });
    store.useTimeline(ROOT, feed.timeline);
    await bundle({});
    const bead_id = 'UI-a';
    store.appendAttempt(ROOT, {
      expected_revision: snapshot().revision,
      attempt: { bead_id, attempt_id: 'first', status: 'failed' }
    });
    store.appendAttempt(ROOT, {
      expected_revision: snapshot().revision,
      attempt: {
        bead_id,
        attempt_id: 'resume',
        resumed_from: 'first',
        status: 'running'
      }
    });

    store.moveToDone(ROOT, {
      bead_id,
      attempt_id: 'resume',
      patch: { status: 'done' }
    });
    const restarted = createHistoryFeed({ workspace_root: ROOT, snapshot });
    for (const event of feed.read().events) {
      restarted.append(event);
    }

    expect(
      restarted.read().events.filter((event) => event.final_notice)
    ).toMatchObject([
      {
        bead_id,
        attempt_id: 'resume',
        parent_attempt_id: 'first',
        request_origin: DIRECT
      }
    ]);
  });
});
