/**
 * The session-facing queue endpoints (UI-1gpj §3.1/§3.2).
 *
 * The GET projection is seeded by writing `queue.json` straight into the state
 * directory: `running` and `pr_wait` rows carrying (and legacy rows lacking) a
 * `serial_lane_id` are exactly the shapes no public store method composes, and
 * the loader is the contract this projection reads through anyway.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest';
import { placePayload } from '../../app/utils/placement/apply.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { __setPlacementServiceForTest } from '../placement/service.js';
import { deploymentFixture } from '../worker/deploy-exclusion-fixture.js';
import { createRepoOperationCoordinator } from '../worker/repo-operation-coordinator.js';
import { createKeyedFrameNormalizer } from '../ws/keyed-frames-fixture.js';

const external_wait_metadata = vi.hoisted(() => ({
  setMetadata: vi.fn(async () => {}),
  unsetMetadata: vi.fn(async () => {}),
  readMetadata: vi.fn(async () => null)
}));
vi.mock('../worker/bd-metadata.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createBdMetadata: () => external_wait_metadata
}));

// The prerequisite read of a serial seat (UI-ua50) answers nothing known, so no
// request waits behind a real `bd`.
vi.mock('../bd.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    runBdJsonProjected: async (
      /** @type {string} */ family,
      /** @type {string[]} */ args,
      /** @type {any} */ options
    ) =>
      args[0] === 'list' && args.includes('--id')
        ? { ok: false }
        : actual.runBdJsonProjected(family, args, options)
  };
});

// `subscribe-worker-queue` triggers the session-lane scan, which would spawn a
// real `bd`; the same seam ws.worker-queue.test.js uses keeps it inert.
vi.mock('../workspace-snapshot-runtime.js', () => ({
  requestWorkspaceSnapshot: async () => ({ ok: false }),
  peekWorkspaceSnapshot: () => null,
  signalWorkspaceSnapshotMutation: () => {},
  __resetWorkspaceSnapshotRuntimeForTest: () => {},
  __setWorkspaceSnapshotCoordinatorFactoryForTest: () => {}
}));

const verifyAuthoringPlacement = vi.hoisted(() => vi.fn());
vi.mock('../worker/authoring-placement.js', async (importOriginal) => ({
  ...(await importOriginal()),
  verifyAuthoringPlacement
}));

const { createApp } = await import('../app.js');
const { registerWorkspace } = await import('../registry-watcher.js');
const {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest,
  __setUnattachedAdmissionCheckForTest,
  createWorkerAttachment
} = await import('../worker/attach.js');
const {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime,
  __setExternalWaitRunForTest
} = await import('../worker/runtime.js');
const { queueFilePath } = await import('../worker/state-paths.js');
const { createScheduler } = await import('../worker/scheduler.js');
const { setConnWorkspace } = await import('../ws/context.js');
const {
  __refreshWorkerAccountCatalogForTest,
  __refreshWorkspaceAccountDefaultsForTest,
  __resetWorkerQueueForTest,
  __setWorkerAccountCatalogForTest,
  __setWorkspaceAccountsReaderForTest,
  handleSubscribeWorkerQueue
} = await import('../ws/worker-handlers.js');

/** @type {string} */
let workspace;
/** @type {string} */
let tmp_state;
/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let base_url;

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-wq-route-ws-'));
  registerWorkspace({
    path: workspace,
    database: path.join(workspace, '.beads')
  });
});

beforeEach(async () => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-wq-route-'));
  process.env.XDG_STATE_HOME = tmp_state;
  __resetWorkerRuntimeForTest();
  __setExternalWaitRunForTest(async () => ({
    code: 1,
    stdout: '',
    stderr: ''
  }));
  __resetWorkerQueueForTest();
  __setWorkerAccountCatalogForTest({
    listClaude: async () => ({ ok: true, accounts: [] })
  });
  __setWorkspaceAccountsReaderForTest(async () => null);
  // The subscribe-time account refresh can otherwise race the HTTP mutation
  // and publish a separate snapshot in the middle of the assertion.
  await __refreshWorkerAccountCatalogForTest();
  __setUnattachedAdmissionCheckForTest(async () => ({ ok: true }));
  verifyAuthoringPlacement.mockReset().mockResolvedValue(false);

  const app = createApp({
    host: '127.0.0.1',
    port: 0,
    app_dir: path.resolve('app'),
    root_dir: workspace,
    // live mode keeps this test independent of the untracked bundle (UI-47y7)
    frontend_mode: 'live'
  });
  server = createServer(app);
  // Bind loopback explicitly: a wildcard bind would expose the test server.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('no address');
  }
  base_url = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(() => resolve(undefined)));
  __resetWorkerQueueForTest();
  __resetWorkerAttachmentsForTest();
  __resetWorkerRuntimeForTest();
  delete process.env.XDG_STATE_HOME;
  removeTempDir(tmp_state);
});

/**
 * @param {string} suffix
 * @param {Record<string, unknown>} [body]
 * @param {boolean} [get]
 */
async function externalWaitRequest(
  suffix,
  body = { root_dir: workspace },
  get = false
) {
  const response = await fetch(
    `${base_url}/api/worker/external-wait${suffix}${get ? `?root_dir=${encodeURIComponent(String(body.root_dir || ''))}` : ''}`,
    get
      ? {}
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        }
  );
  return {
    status: response.status,
    body: await response.json(),
    cache_control: response.headers.get('cache-control')
  };
}

/** @returns {import('../worker/external-wait/store.js').WaitInput} */
function waitInput() {
  const log_path = path.join(tmp_state, 'process.log');
  fs.writeFileSync(log_path, 'rc=0\n');
  return {
    root_dir: workspace,
    bead_id: 'UI-wait',
    owner: {
      kind: 'session',
      session_ref: 'codex:test',
      session_pid: 123,
      session_start: 'Mon Sep 21 00:00:00 2026'
    },
    worktree: workspace,
    execution_sha: 'a'.repeat(40),
    jobs: [
      {
        adapter: 'process',
        pid: 123,
        workdir: workspace,
        log_path,
        submitted_at: '2026-09-21T00:00:00.000Z'
      }
    ]
  };
}

test.each([
  '',
  '/w-000000000000/hold',
  '/w-000000000000',
  '/w-000000000000/check',
  '/w-000000000000/stop',
  '/w-000000000000/resume'
])('rejects an unregistered external wait workspace for %s', async (suffix) => {
  const result = await externalWaitRequest(
    suffix,
    { root_dir: '/tmp/not-registered' },
    suffix === '/w-000000000000'
  );

  expect(result).toMatchObject({
    status: 400,
    body: {
      ok: false,
      error: 'bad_request',
      message:
        'root_dir could not be verified as a registered workspace root; send the absolute workspace root path, not a worktree path'
    },
    cache_control: 'no-store'
  });
});

test.each(['', '/hold', '/check', '/stop', '/resume'])(
  'rejects an invalid external wait id for %s',
  async (suffix) => {
    const result = await externalWaitRequest(
      `/invalid${suffix}`,
      { root_dir: workspace },
      suffix === ''
    );

    expect(result).toMatchObject({
      status: 400,
      body: {
        ok: false,
        error: 'bad_request',
        message: 'wait_id is not a valid external wait id'
      }
    });
  }
);

test.each(['', '/hold', '/check', '/stop', '/resume'])(
  'returns 404 for an unknown external wait at %s',
  async (suffix) => {
    const result = await externalWaitRequest(
      `/w-000000000000${suffix}`,
      { root_dir: workspace, mode: 'fork' },
      suffix === ''
    );

    expect(result).toMatchObject({ status: 404, body: { error: 'not_found' } });
  }
);

test('registers an external wait after observing its process', async () => {
  const result = await externalWaitRequest('', waitInput());

  expect(result).toMatchObject({
    status: 200,
    body: { ok: true, decision: 'done', jobs: [{ state: 'COMPLETED' }] },
    cache_control: 'no-store'
  });
});

test('reads a full external wait record', async () => {
  const record = getWorkerRuntime().externalWaitStore.insert(
    workspace,
    waitInput()
  );

  const result = await externalWaitRequest(
    `/${record.wait_id}`,
    { root_dir: workspace },
    true
  );

  expect(result.status).toBe(200);
  expect(result.body).toEqual(record);
});

test.each(['hold', 'check'])(
  'observes completion through the external wait %s route',
  async (method) => {
    const runtime = getWorkerRuntime();
    const resume = vi.fn(async () => ({
      ok: /** @type {const} */ (true),
      attempt_id: 'unused'
    }));
    runtime.setExternalWaitHooks({ resume });
    const record = runtime.externalWaitStore.insert(workspace, waitInput());

    const result = await externalWaitRequest(`/${record.wait_id}/${method}`);

    expect(result.status).toBe(200);
    expect(result.body[method === 'hold' ? 'state' : 'stage']).toBe('done');
    expect(resume).not.toHaveBeenCalled();
  }
);

test('stops external observation and confirms the metadata removal', async () => {
  const record = getWorkerRuntime().externalWaitStore.insert(
    workspace,
    waitInput()
  );

  const result = await externalWaitRequest(`/${record.wait_id}/stop`);

  expect(result).toMatchObject({ status: 200, body: { stage: 'stopped' } });
  expect(external_wait_metadata.unsetMetadata).toHaveBeenCalledWith(
    'UI-wait',
    'external_wait'
  );
  expect(external_wait_metadata.readMetadata).toHaveBeenCalledWith(
    'UI-wait',
    'external_wait'
  );
});

test('delegates a manual external wait resume through the runtime hook', async () => {
  const runtime = getWorkerRuntime();
  const resume = vi.fn(async () => ({
    ok: /** @type {const} */ (true),
    attempt_id: 'resumed-attempt'
  }));
  runtime.setExternalWaitHooks({ resume });
  const record = runtime.externalWaitStore.insert(workspace, {
    ...waitInput(),
    stage: 'completing'
  });

  const result = await externalWaitRequest(`/${record.wait_id}/resume`, {
    root_dir: workspace,
    mode: 'fresh'
  });

  expect(result).toMatchObject({
    status: 200,
    body: { ok: true, attempt_id: 'resumed-attempt' }
  });
  expect(resume).toHaveBeenCalledWith(workspace, record.wait_id, 'fresh');
});

test('reports HTTP feedback persistence errors without retrying the resume hook', async () => {
  const runtime = getWorkerRuntime();
  const resume = vi.fn(async () => {
    throw new Error('feedback_write_failed');
  });
  runtime.setExternalWaitHooks({ resume });
  const record = runtime.externalWaitStore.insert(workspace, {
    ...waitInput(),
    stage: 'completing'
  });

  const result = await externalWaitRequest(`/${record.wait_id}/resume`, {
    root_dir: workspace,
    mode: 'session'
  });

  expect(result).toMatchObject({
    status: 500,
    body: { ok: false, error: 'internal_error' }
  });
  expect(resume).toHaveBeenCalledExactlyOnceWith(
    workspace,
    record.wait_id,
    'session'
  );
  expect(runtime.externalWaitStore.get(workspace, record.wait_id)?.stage).toBe(
    'completing'
  );
});

/**
 * Write a `queue.json` the store has not loaded yet.
 *
 * @param {Record<string, unknown>} raw
 */
function seedQueueFile(raw) {
  const file = queueFilePath(workspace);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(raw));
}

/**
 * @param {string} query
 * @returns {Promise<{ status: number, body: any, cache_control: string|null }>}
 */
async function getQueue(query) {
  const response = await fetch(`${base_url}/api/worker/queue?${query}`);
  return {
    status: response.status,
    body: await response.json().catch(() => null),
    cache_control: response.headers.get('cache-control')
  };
}

test('W1 advertises v1 and returns only the public waiting position', async () => {
  const store = getWorkerRuntime().queueStore;
  store.registerDirectPrerequisite(
    workspace,
    store.snapshot(workspace).revision,
    {
      bead_id: 'UI-wait',
      request_id: 'private-token',
      round: 1,
      agent: 'agy',
      original_session_id: '019f0327-4d2d-7f20-9c49-bda55c63e03c',
      evidence: { path: '/private/item', sha256: '0'.repeat(64) },
      prerequisites: [
        { root_dir: workspace, bead_id: 'UI-before', effect: 'closed' }
      ]
    },
    { lane: 'parallel', index: 0 }
  );

  const { body } = await getQueue('root_dir=' + encodeURIComponent(workspace));

  expect(body.direct_prerequisite).toEqual({ version: 1 });
  expect(body.direct_prerequisites).toEqual([
    {
      bead_id: 'UI-wait',
      position: { lane: 'parallel', index: 0 },
      state: 'waiting',
      prerequisite_reasons: []
    }
  ]);
  expect(JSON.stringify(body)).not.toContain('private-token');
});

test('W1/W6 refuses a different request without exposing or consuming a delivery', async () => {
  const store = getWorkerRuntime().queueStore;
  const scheduler = createScheduler(/** @type {any} */ ({ store, bd: {} }));
  __registerWorkerAttachmentForTest(
    workspace,
    /** @type {any} */ ({ scheduler })
  );
  const key = {
    root_dir: workspace,
    version: 1,
    round: 2,
    bead_id: 'UI-1',
    operation: 'status'
  };
  const saved = store.registerDirectPrerequisite(
    workspace,
    store.snapshot(workspace).revision,
    {
      bead_id: key.bead_id,
      round: 2,
      request_id: 'owner',
      agent: 'codex',
      original_session_id: '019f0327-4d2d-7f20-9c49-bda55c63e03c',
      evidence: { path: '/private/item', sha256: '0'.repeat(64) },
      prerequisites: [
        { root_dir: workspace, bead_id: 'UI-2', effect: 'closed' }
      ]
    },
    { lane: 'parallel', index: 0 }
  );
  store.updateDirectPrerequisite(
    workspace,
    saved.queue.direct_prerequisites[key.bead_id],
    { state: 'delivered', slot: true, reservation_id: 'private-reservation' }
  );
  const post = async (/** @type {string} */ request_id) =>
    (
      await fetch(base_url + '/api/worker/queue/direct-prerequisite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...key, request_id })
      })
    ).json();

  const stale = await post('stale');
  const current = await post('owner');

  expect(stale.outcome).toBe('conflict');
  expect(stale).not.toHaveProperty('position');
  expect(stale).not.toHaveProperty('state');
  expect(current).toMatchObject({
    outcome: 'matched',
    state: 'delivered',
    position: { lane: 'parallel', index: 0 }
  });
  expect(JSON.stringify(current)).not.toContain('private-reservation');
});

test.each(['unknown', 'register', 'claim', 'cancel'])(
  'W1 rejects malformed %s requests before touching the queue',
  async (operation) => {
    const body = {
      operation,
      root_dir: workspace,
      version: 1,
      round: 1,
      request_id: 'abc',
      bead_id: 'UI-1'
    };

    const response = await fetch(
      base_url + '/api/worker/queue/direct-prerequisite',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }
    );

    expect(response.status).toBe(400);
  }
);

test('reads a Worker-owned opening without treating a copied session as an opening', async () => {
  const store = getWorkerRuntime().queueStore;
  const session = 'session-authoring';
  store.recordInteractiveSession(workspace, {
    kind: 'spec_authoring',
    provider: 'claude',
    session_id: session,
    session_id_source: 'launch',
    bead_id: 'UI-target',
    pane_id: '%1',
    tmux_session: 'test',
    tmux_window: '1',
    state: 'live',
    launched_at: 1,
    authoring: {
      source: 'UI-source',
      kind: 'prerequisite',
      origin: 'automatic'
    }
  });
  const read = (/** @type {string} */ id) =>
    fetch(
      `${base_url}/api/worker/authoring-opening?${new URLSearchParams({ root_dir: workspace, session: id })}`
    );

  const opened = await read(session);
  const copied = await read('session-copy');

  expect(await opened.json()).toMatchObject({
    version: 'authoring-v1',
    session,
    root: workspace,
    target: 'UI-target',
    source: 'UI-source',
    origin: 'automatic'
  });
  expect(copied.status).toBe(404);
});

/** @type {import('../worker/authoring-evidence.js').AuthoringVerification} */
const AUTHORING_PROOF = {
  version: 'authoring-v1',
  session: 'session-authoring',
  target: 'UI-target',
  artifact: 'a'.repeat(40),
  decision_sha256: 'b'.repeat(64)
};

/**
 * @param {Record<string, unknown>} body
 * @returns {Promise<{ status: number, body: any }>}
 */
async function postPlace(body) {
  const response = await fetch(`${base_url}/api/worker/queue/place`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return {
    status: response.status,
    body: await response.json().catch(() => null)
  };
}

test.each([true, false])(
  'seats an automatic request only after verification resolves to %s',
  async (accepted) => {
    const store = getWorkerRuntime().queueStore;
    verifyAuthoringPlacement.mockResolvedValueOnce(accepted);
    __setUnattachedAdmissionCheckForTest(async () => ({
      ok: true,
      issue: { metadata: { impl_entry: 'user@' + 'a'.repeat(40) } }
    }));

    const result = await postPlace({
      root_dir: workspace,
      bead_id: 'UI-target',
      request_ref: 'directive:1',
      expected_revision: store.snapshot(workspace).revision,
      authoring_verification: AUTHORING_PROOF
    });

    expect(result.body).toMatchObject(
      accepted
        ? { applied: true }
        : { applied: false, reason: 'authoring_verification_invalid' }
    );
    __resetWorkerRuntimeForTest();
    const queue = getWorkerRuntime().queueStore.snapshot(workspace);
    expect(queue.request_origins).toEqual({});
    expect(queue.authoring_placements).toEqual(
      accepted ? { 'UI-target': AUTHORING_PROOF } : {}
    );
    expect(queue.queue.map((row) => row.bead_id)).toEqual(
      accepted ? ['UI-target'] : []
    );
  }
);

test.each(['UI-other', 'UI-first'])(
  'guards only the verified authoring prefix while %s joins the queue',
  async (id) => {
    const store = getWorkerRuntime().queueStore;
    const decision = JSON.stringify({
      version: 'authoring-v1',
      target: 'UI-target',
      route: 'full_plan',
      members: [{ id: 'UI-first' }, { id: 'UI-target' }]
    });
    const proof = {
      ...AUTHORING_PROOF,
      decision_sha256: createHash('sha256').update(decision).digest('hex')
    };
    __setUnattachedAdmissionCheckForTest(async () => ({
      ok: true,
      issue: {
        id: 'UI-target',
        status: 'open',
        metadata: { authoring_decision_v1: decision }
      }
    }));
    verifyAuthoringPlacement.mockImplementationOnce(async () => {
      store.place(workspace, { bead_id: id, expected_revision: 0 });
      return true;
    });

    const result = await postPlace({
      root_dir: workspace,
      auto_position: true,
      bead_id: 'UI-target',
      expected_revision: 0,
      authoring_verification: proof
    });

    expect(result.body.applied).toBe(id === 'UI-other');
    expect(result.body.conflict).toBe(id === 'UI-first');
  }
);

describe.each(['single', 'bundle'])('automatic %s', (kind) => {
  const members = kind === 'single' ? ['UI-target'] : ['UI-target', 'UI-next'];
  const submit = (/** @type {number} */ expected_revision) => {
    const request = {
      root_dir: workspace,
      expected_revision,
      authoring_verification: AUTHORING_PROOF
    };
    return kind === 'single'
      ? postPlace({ ...request, bead_id: members[0], index: 0 })
      : postPlaceBundle({
          ...request,
          lane: 's1',
          binds: [],
          steps: members.map((bead_id, index) => ({ bead_id, index }))
        });
  };

  test.each(['before', 'admission', 'verification'])(
    'accepts automatic placement after an unrelated queue write during %s',
    async (phase) => {
      const store = getWorkerRuntime().queueStore;
      const revision = store.snapshot(workspace).revision;
      const update = () =>
        store.recordAdmission(workspace, {
          bead_id: 'UI-other',
          reason: 'grace_period'
        });
      if (phase === 'before') {
        update();
      }
      __setUnattachedAdmissionCheckForTest(async () => {
        if (phase === 'admission') {
          update();
        }
        return { ok: true };
      });
      verifyAuthoringPlacement.mockImplementationOnce(async () => {
        if (phase === 'verification') {
          update();
        }
        return true;
      });

      const { body } = await submit(revision);

      expect(body).toMatchObject({ applied: true });
      const queue = store.snapshot(workspace);
      const rows =
        kind === 'single' ? queue.queue : queue.serial_lanes[0].entries;
      expect(rows.map((row) => row.bead_id)).toEqual(members);
      expect(queue.admission).toHaveProperty('UI-other');
      expect(queue.authoring_placements).toEqual(
        Object.fromEntries(members.map((id) => [id, AUTHORING_PROOF]))
      );
    }
  );

  test.each([true, false])(
    'rejects evidence changed during admission (admitted %s)',
    async (ok) => {
      const store = getWorkerRuntime().queueStore;
      const before = store.snapshot(workspace);
      let current = true;
      verifyAuthoringPlacement.mockImplementationOnce(async () => current);
      __setUnattachedAdmissionCheckForTest(async () => {
        current = false;
        return ok ? { ok: true } : { ok: false, reason: 'worker_ineligible' };
      });

      const { body } = await submit(before.revision);

      expect(body).toEqual({
        ok: true,
        applied: false,
        conflict: false,
        reason: 'authoring_verification_invalid'
      });
      expect(store.snapshot(workspace)).toEqual(before);
    }
  );

  test.each(['admission', 'verification'])(
    'rejects a prefix change during %s without publishing a placement',
    async (phase) => {
      const store = getWorkerRuntime().queueStore;
      const sock = await subscribePlacementSocket();
      const revision = store.snapshot(workspace).revision;
      const change = () =>
        store.place(workspace, {
          expected_revision: revision,
          bead_id: 'UI-first'
        });
      __setUnattachedAdmissionCheckForTest(async () => {
        if (phase === 'admission') {
          change();
        }
        return { ok: true };
      });
      verifyAuthoringPlacement.mockImplementationOnce(async () => {
        if (phase === 'verification') {
          change();
        }
        return phase === 'verification';
      });

      const { body } = await submit(revision);

      expect(body).toEqual({
        ok: true,
        applied: false,
        conflict: true,
        revision: revision + 1
      });
      const queue = store.snapshot(workspace);
      expect(queue.queue.map((row) => row.bead_id)).toEqual(['UI-first']);
      expect(queue.serial_lanes[0].entries).toEqual([]);
      expect(queue.authoring_placements).toEqual({});
      expect(sock.sent).toEqual([]);
    }
  );

  test('rejects evidence based on a temporary prefix even after the original seats return', async () => {
    const store = getWorkerRuntime().queueStore;
    const revision = store.snapshot(workspace).revision;
    __setUnattachedAdmissionCheckForTest(async () => {
      store.place(workspace, {
        expected_revision: revision,
        bead_id: 'UI-first'
      });
      return { ok: true };
    });
    verifyAuthoringPlacement.mockImplementationOnce(async () => {
      store.remove(workspace, {
        expected_revision: revision + 1,
        bead_id: 'UI-first'
      });
      return true;
    });

    const { body } = await submit(revision);

    expect(body).toMatchObject({ applied: false, conflict: true });
    expect(store.snapshot(workspace).authoring_placements).toEqual({});
  });

  test('rejects an unknown older revision before admission', async () => {
    seedQueueFile({ revision: 7 });
    verifyAuthoringPlacement.mockResolvedValueOnce(true);

    const { body } = await submit(6);

    expect(body).toEqual({
      ok: true,
      applied: false,
      conflict: true,
      revision: 7
    });
    expect(verifyAuthoringPlacement).not.toHaveBeenCalled();
  });
});

test('places a bead manually after a previous automatic seat was retired', async () => {
  const bead_id = AUTHORING_PROOF.target;
  seedQueueFile({ authoring_placements: { [bead_id]: AUTHORING_PROOF } });
  const attachment = createWorkerAttachment(workspace, {
    bd: {
      snapshotBead: async () => ({
        bead_id,
        route: 'quick_fix',
        description: '현재 수동 배치 판본',
        target_base: 'main'
      })
    },
    gh: { checkAvailability: async () => ({ state: 'ok' }) }
  });
  vi.spyOn(attachment.scheduler, 'tick').mockResolvedValue(undefined);
  __registerWorkerAttachmentForTest(workspace, attachment);
  const store = getWorkerRuntime().queueStore;

  const result = await postPlace({
    root_dir: workspace,
    bead_id,
    expected_revision: store.snapshot(workspace).revision
  });

  expect(result.body).toMatchObject({ applied: true });
  expect(store.snapshot(workspace).authoring_placements).not.toHaveProperty(
    bead_id
  );
});

test('drops automatic placement evidence when a queued bead completes', () => {
  const bead_id = AUTHORING_PROOF.target;
  const store = getWorkerRuntime().queueStore;
  store.place(workspace, {
    bead_id,
    expected_revision: store.snapshot(workspace).revision,
    authoring: AUTHORING_PROOF
  });

  const finished = store.moveToDone(workspace, { bead_id });

  expect(finished.ok).toBe(true);
  expect(finished.queue.authoring_placements).not.toHaveProperty(bead_id);
});

/**
 * @param {Record<string, unknown>} body
 */
async function postRemove(body) {
  const response = await fetch(`${base_url}/api/worker/queue/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return {
    status: response.status,
    body: await response.json().catch(() => null),
    cache_control: response.headers.get('cache-control'),
    cors: response.headers.get('access-control-allow-origin')
  };
}

test.each([
  ['without expected_revision', { bead_id: 'UI-a' }],
  ['without bead_id', { expected_revision: 0 }],
  [
    'with an unregistered root_dir',
    {
      root_dir: '/tmp/unregistered-remove',
      bead_id: 'UI-a',
      expected_revision: 0
    }
  ],
  [
    'with a fractional expected_revision',
    { bead_id: 'UI-a', expected_revision: 0.5 }
  ]
])('rejects a remove %s', async (_name, fields) => {
  const { status, body } = await postRemove({ root_dir: workspace, ...fields });

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test('reports conflict on a stale remove revision', async () => {
  seedQueueFile({ revision: 7, queue: [{ bead_id: 'UI-a' }] });

  const { status, body } = await postRemove({
    root_dir: workspace,
    bead_id: 'UI-a',
    expected_revision: 6
  });

  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: false,
    conflict: true,
    revision: 7
  });
});

test('removes a waiting bead and reports the new revision', async () => {
  seedQueueFile({ revision: 7, queue: [{ bead_id: 'UI-a' }] });

  const { status, body, cache_control, cors } = await postRemove({
    root_dir: workspace,
    bead_id: 'UI-a',
    expected_revision: 7
  });

  expect(status).toBe(200);
  expect(body).toEqual({ ok: true, applied: true, revision: 8 });
  expect(cache_control).toBe('no-store');
  expect(cors).toBeNull();
  expect(getWorkerRuntime().queueStore.snapshot(workspace).queue).toEqual([]);
});

test('reports not_found for an absent bead', async () => {
  const { status, body } = await postRemove({
    root_dir: workspace,
    bead_id: 'UI-absent',
    expected_revision: 0
  });

  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: false,
    conflict: false,
    reason: 'not_found'
  });
  expect(getWorkerRuntime().queueStore.snapshot(workspace).revision).toBe(0);
});

/**
 * @returns {Promise<any>}
 */
async function subscribePlacementSocket() {
  // Prime workspace defaults before the first snapshot. The catalog refresh
  // is started by subscription and can be joined before measuring HTTP pushes.
  await __refreshWorkspaceAccountDefaultsForTest(workspace);
  const normalize = createKeyedFrameNormalizer();
  /** @type {any} */
  const sock = {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      sock.sent.push(normalize(String(msg)));
    }
  };
  setConnWorkspace(sock, /** @type {any} */ ({ root_dir: workspace }));
  handleSubscribeWorkerQueue(sock, {
    id: 's1',
    type: 'subscribe-worker-queue',
    payload: { id: 'wq' }
  });
  await __refreshWorkerAccountCatalogForTest();
  sock.sent = [];
  return sock;
}

test('rejects a GET without root_dir', async () => {
  const { status, body } = await getQueue('');

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test('rejects a relative root_dir', async () => {
  const { status, body } = await getQueue('root_dir=relative/path');

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test('rejects a root_dir outside the registered workspaces', async () => {
  const { status, body } = await getQueue(
    `root_dir=${encodeURIComponent('/tmp/example/not-registered')}`
  );

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test('projects the parallel lane ahead of the configured serial lanes', async () => {
  seedQueueFile({
    revision: 7,
    serial_lane_count: 2,
    queue: [{ bead_id: 'UI-par', added_at: 11 }],
    serial_lanes: [
      { id: 's1', entries: [] },
      { id: 's2', entries: [{ bead_id: 'UI-ser', added_at: 22 }] }
    ]
  });

  const { status, body, cache_control } = await getQueue(
    `root_dir=${encodeURIComponent(workspace)}`
  );

  expect(status).toBe(200);
  expect(cache_control).toBe('no-store');
  expect(body).toMatchObject({ ok: true, revision: 7, serial_lane_count: 2 });
  expect(body.lanes).toEqual([
    { id: 'parallel', entries: [{ bead_id: 'UI-par', added_at: 11 }] },
    { id: 's1', entries: [] },
    { id: 's2', entries: [{ bead_id: 'UI-ser', added_at: 22 }] }
  ]);
});

test('projects live implementation attempts and nothing else', async () => {
  seedQueueFile({
    revision: 4,
    serial_lane_count: 1,
    attempts: {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-impl',
        status: 'running',
        serial_lane_id: null
      },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-parked',
        status: 'parked',
        kind: 'implementation',
        serial_lane_id: null
      },
      a3: {
        attempt_id: 'a3',
        bead_id: 'UI-review',
        status: 'running',
        kind: 'review_session',
        serial_lane_id: null
      },
      a4: {
        attempt_id: 'a4',
        bead_id: 'UI-external',
        status: 'running',
        external_conflict: true,
        serial_lane_id: null
      }
    }
  });

  const { body } = await getQueue(`root_dir=${encodeURIComponent(workspace)}`);

  expect(body.attempts).toEqual([
    {
      attempt_id: 'a1',
      bead_id: 'UI-impl',
      status: 'running',
      kind: 'implementation'
    },
    {
      attempt_id: 'a2',
      bead_id: 'UI-parked',
      status: 'parked',
      kind: 'implementation'
    }
  ]);
});

test('identifies the unplaced members after a partial plan bundle placement', async () => {
  const bundle = ['UI-queued', 'UI-running', 'UI-parked', 'UI-remaining'];
  seedQueueFile({
    revision: 6,
    serial_lane_count: 1,
    serial_lanes: [
      { id: 's1', entries: [{ bead_id: 'UI-queued', added_at: 10 }] }
    ],
    attempts: {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-running',
        status: 'running',
        serial_lane_id: null
      },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-parked',
        status: 'parked',
        serial_lane_id: 's1'
      }
    }
  });

  const { status, body } = await getQueue(
    `root_dir=${encodeURIComponent(workspace)}`
  );
  const active = [
    ...body.lanes.flatMap(
      (/** @type {{ entries: {bead_id: string}[] }} */ lane) => lane.entries
    ),
    ...body.running,
    ...body.attempts
  ].map((row) => row.bead_id);

  expect(status).toBe(200);
  expect(body.running).toEqual([
    { bead_id: 'UI-running', serial_lane_id: null }
  ]);
  expect(bundle.filter((id) => !active.includes(id))).toEqual(['UI-remaining']);
});

test('keeps the existing GET keys alongside pending repository operations', async () => {
  seedQueueFile({
    revision: 9,
    serial_lane_count: 1,
    queue: [{ bead_id: 'UI-par', added_at: 11 }],
    serial_lanes: [{ id: 's1', entries: [] }],
    attempts: {}
  });

  const { body } = await getQueue(`root_dir=${encodeURIComponent(workspace)}`);

  expect(Object.keys(body).sort()).toEqual([
    'attempts',
    'auto_position',
    'direct_prerequisite',
    'direct_prerequisites',
    'lanes',
    'ok',
    'pr_wait',
    'queue_actions',
    'repo_operations',
    'revision',
    'running',
    'serial_lane_count',
    'shared_spec_version'
  ]);
  expect(body).toMatchObject({
    ok: true,
    auto_position: true,
    queue_actions: 1,
    shared_spec_version: 1,
    revision: 9,
    serial_lane_count: 1,
    repo_operations: [],
    running: [],
    pr_wait: []
  });
});

test('projects and excludes a single deployment with the same pinned request after a lost reply', async () => {
  const env = await deploymentFixture(workspace, getWorkerRuntime().queueStore);
  __registerWorkerAttachmentForTest(
    workspace,
    /** @type {never} */ ({
      repo: workspace,
      repoOperationCoordinator: env.coordinator,
      scheduler: { observeQuickfixDeployWaits: () => {} }
    })
  );
  const query = 'root_dir=' + encodeURIComponent(workspace);
  const { body } = await getQueue(query);
  const request = env.requestFor('a');
  const post = async (/** @type {any} */ payload, referer = '/') =>
    fetch(base_url + '/api/worker/repo-operations/skip-deploy', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        referer: base_url + referer
      },
      body: JSON.stringify(payload)
    });

  expect(body.deploy_cards[env.ids.a]).toMatchObject({
    action: 'skip-deploy',
    target: { quickfix_attempt_id: 'Demo-a-1' }
  });
  expect((await post({ ...request, confirmed: false })).status).toBe(400);
  expect((await post(request, '/next/')).status).toBe(403);
  expect(
    (await cancelOperation({ ...env.requestFor('b'), bead_id: 'other' })).body
      .applied
  ).toBe(false);
  expect(env.snapshot().revision).toBe(request.expected_revision);
  expect(await (await post(request)).json()).toMatchObject({ applied: true });
  await vi.waitFor(() => expect(env.starts).toEqual(['b'.repeat(40)]));
  expect(await (await post(request)).json()).toMatchObject({
    applied: true,
    replayed: true
  });
  expect(
    (await getQueue(query)).body.deploy_cards[env.ids.a].receipt
  ).toMatchObject({ request_id: request.request_id });
});

function attachOperations() {
  const { queueStore: store, locks } = getWorkerRuntime();
  const coordinator = createRepoOperationCoordinator({
    workspace,
    repo: workspace,
    store,
    locks,
    gitRun: async () => {
      throw new Error('unexpected git');
    }
  });
  __registerWorkerAttachmentForTest(
    workspace,
    /** @type {never} */ ({
      repo: workspace,
      repoOperationCoordinator: coordinator,
      scheduler: { observeQuickfixDeployWaits: () => {} }
    })
  );
  return store;
}

/** @param {string} operation_id
 * @param {'verify'|'deploy'|'job'} kind
 * @param {string} [repo_id]
 */
function queueOperation(operation_id, kind, repo_id = workspace) {
  const sha = 'c'.repeat(40);
  return getWorkerRuntime().queueStore.ensureRepoOperation(workspace, {
    repo_id,
    kind,
    operation_id,
    subjects: [
      { bead_id: 'UI-a', merged_sha: sha },
      { bead_id: 'UI-b', merged_sha: sha }
    ],
    target_base: 'main',
    effective_base_sha: sha,
    script_blob_sha: sha,
    script_mode: '100755',
    ...(kind === 'verify' ? { verify_wait_timeout_ms: 1000 } : {})
  }).queue;
}

test('projects only local waiting operations and affected Beads from the same revision', async () => {
  attachOperations();
  queueOperation('foreign', 'verify', tmp_state);
  queueOperation('job', 'job');
  queueOperation('deploy', 'deploy');
  const queue = queueOperation('verify', 'verify');

  const { body } = await getQueue(
    new URLSearchParams({ root_dir: workspace }).toString()
  );

  expect(body.revision).toBe(queue.revision);
  expect(body.repo_operations).toEqual([
    {
      operation_id: 'deploy',
      kind: 'deploy',
      state: 'queued',
      bead_ids: ['UI-a', 'UI-b']
    },
    {
      operation_id: 'verify',
      kind: 'verify',
      state: 'queued',
      bead_ids: ['UI-a', 'UI-b']
    }
  ]);
});

test('offers a pending manual receipt once and removes it from cancellation targets', async () => {
  const store = attachOperations();
  const { queue } = store.admitManualDeploy(workspace, {
    repo_id: workspace,
    operation_id: 'manual-first',
    request_id: 'first',
    placement: 'normal'
  });
  const query = new URLSearchParams({ root_dir: workspace }).toString();

  const before = await getQueue(query);
  await cancelOperation({
    root_dir: workspace,
    operation_id: 'manual-first',
    expected_revision: queue.revision
  });
  const after = await getQueue(query);

  expect(before.body.repo_operations).toEqual([
    {
      operation_id: 'manual-first',
      kind: 'deploy',
      state: 'queued',
      bead_ids: []
    }
  ]);
  expect(after.body.repo_operations).toEqual([]);
});

test('includes Beads following a shared deployment retry from its predecessor', async () => {
  const store = attachOperations();
  const prior = queueOperation('original', 'deploy').repo_operations.original;
  store.settleRepoOperation(workspace, {
    operation_id: 'original',
    attempt_id: prior.attempt_id,
    exit_code: 1,
    signal: null
  });
  store.ensureRepoOperation(workspace, {
    operation_id: 'successor',
    retry_of: 'original',
    repo_id: workspace,
    kind: 'deploy',
    subjects: [prior.subjects[0]],
    effective_base_sha: prior.effective_base_sha,
    target_base: prior.target_base,
    script_mode: prior.script_mode,
    script_blob_sha: prior.script_blob_sha
  });

  const { body } = await getQueue(
    new URLSearchParams({ root_dir: workspace }).toString()
  );

  expect(body.repo_operations).toMatchObject([
    { operation_id: 'successor', bead_ids: ['UI-a', 'UI-b'] }
  ]);
});

/** @param {Record<string, unknown>} body */
async function cancelOperation(body) {
  const response = await fetch(
    `${base_url}/api/worker/repo-operations/cancel`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root_dir: workspace, ...body })
    }
  );
  return {
    status: response.status,
    body: await response.json().catch(() => null),
    cache_control: response.headers.get('cache-control'),
    cors: response.headers.get('access-control-allow-origin')
  };
}

test('cancels exactly one operation at the current revision and refuses both forms of replay', async () => {
  const store = attachOperations();
  const { revision } = queueOperation('deploy', 'deploy');
  const request = { operation_id: 'deploy', expected_revision: revision };

  const applied = await cancelOperation(request);
  const stale = await cancelOperation(request);
  const duplicate = await cancelOperation({
    ...request,
    expected_revision: revision + 1
  });

  expect(applied).toEqual({
    status: 200,
    cache_control: 'no-store',
    cors: null,
    body: { ok: true, applied: true, revision: revision + 1 }
  });
  expect(stale.body).toEqual({
    ok: true,
    applied: false,
    conflict: true,
    revision: revision + 1
  });
  expect(duplicate.body).toEqual({
    ok: true,
    applied: false,
    conflict: false,
    reason: 'rejected'
  });
  expect(store.snapshot(workspace).revision).toBe(revision + 1);
});

test.each([
  { operation_id: 'x' },
  { expected_revision: 1 },
  { operation_id: ' ', expected_revision: 0 },
  { operation_id: 7, expected_revision: 0 },
  { operation_id: 'x', expected_revision: -1 },
  { operation_id: 'x', expected_revision: 0.1 },
  { operation_id: 'x', expected_revision: '0' },
  { root_dir: 'relative/unregistered', operation_id: 'x', expected_revision: 0 }
])('refuses malformed cancellation %j', async (input) => {
  const response = await cancelOperation(input);

  expect(response).toMatchObject({
    status: 400,
    body: { ok: false, error: 'bad_request' }
  });
});

test.each(['other', 'job', 'unknown', 'constructor', 'running', 'done'])(
  'rejects cancellation of %s without a write',
  async (operation_id) => {
    const store = attachOperations();
    queueOperation('other', 'deploy', tmp_state);
    queueOperation('job', 'job');
    for (const id of ['running', 'done']) {
      const { repo_operations } = queueOperation(id, 'deploy');
      const run = {
        operation_id: id,
        attempt_id: repo_operations[id].attempt_id
      };
      store.startRepoOperation(workspace, {
        ...run,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: 'test.log'
      });
      if (id === 'done') {
        store.settleRepoOperation(workspace, {
          ...run,
          exit_code: 0,
          signal: null
        });
      }
    }
    const before = store.snapshot(workspace);

    const response = await cancelOperation({
      operation_id,
      expected_revision: before.revision
    });

    expect(response.body).toMatchObject({
      ok: true,
      applied: false,
      conflict: false
    });
    expect(store.snapshot(workspace)).toEqual(before);
  }
);

test('projects one running row per bead from that bead last running attempt', async () => {
  seedQueueFile({
    revision: 3,
    serial_lane_count: 2,
    attempts: {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-run',
        status: 'running',
        serial_lane_id: null
      },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-run',
        status: 'running',
        serial_lane_id: 's2'
      },
      a3: {
        attempt_id: 'a3',
        bead_id: 'UI-settled',
        status: 'done',
        serial_lane_id: 's1'
      },
      a4: {
        attempt_id: 'a4',
        bead_id: 'UI-parallel-run',
        status: 'running',
        serial_lane_id: null
      }
    }
  });

  const { body } = await getQueue(`root_dir=${encodeURIComponent(workspace)}`);

  expect(body.running).toEqual([
    { bead_id: 'UI-run', serial_lane_id: 's2' },
    { bead_id: 'UI-parallel-run', serial_lane_id: null }
  ]);
});

test('projects a legacy pr_wait row without a lane as null', async () => {
  seedQueueFile({
    revision: 4,
    serial_lane_count: 2,
    pr_wait: [
      { bead_id: 'UI-pr', added_at: 44, serial_lane_id: 's1' },
      { bead_id: 'UI-legacy', added_at: 55 }
    ]
  });

  const { body } = await getQueue(`root_dir=${encodeURIComponent(workspace)}`);

  expect(body.pr_wait).toEqual([
    { bead_id: 'UI-pr', serial_lane_id: 's1' },
    { bead_id: 'UI-legacy', serial_lane_id: null }
  ]);
});

test('chooses the current parallel tail after another issue arrives during admission', async () => {
  const store = getWorkerRuntime().queueStore;
  const initial = await getQueue(`root_dir=${encodeURIComponent(workspace)}`);
  __setUnattachedAdmissionCheckForTest(async () => {
    store.place(workspace, { bead_id: 'UI-other', expected_revision: 0 });
    return { ok: true };
  });

  const result = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    auto_position: true,
    expected_revision: 0
  });

  expect(initial.body.auto_position).toBe(true);
  expect(result.body).toMatchObject({
    applied: true,
    revision: 2,
    lane: 'parallel',
    index: 1,
    positions: [
      { bead_id: 'UI-a', lane: 'parallel', index: 1, source: 'fallback' }
    ]
  });
});

test('seats an automatic bundle at the designated lane tail in selection order', async () => {
  const body = {
    root_dir: workspace,
    auto_position: true,
    bead_ids: ['UI-z', 'UI-a'],
    lane: 's1',
    expected_revision: 0
  };

  const result = await postPlaceBundle(body);

  expect(result.body).toMatchObject({
    applied: true,
    revision: 1,
    positions: [
      { bead_id: 'UI-z', lane: 's1', index: 0 },
      { bead_id: 'UI-a', lane: 's1', index: 1 }
    ]
  });
});

test('rejects a fabricated preview instead of treating it as automatic selection', async () => {
  const result = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    auto_position: true,
    expected_revision: 0,
    append_preview: {}
  });

  expect(result.status).toBe(400);
  expect(getWorkerRuntime().queueStore.snapshot(workspace).revision).toBe(0);
});

test('rejects a place without expected_revision', async () => {
  const { status, body } = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a'
  });

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test('rejects a place naming an unknown lane', async () => {
  const { status, body } = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    lane: 'serial',
    expected_revision: 0
  });

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test('rejects a place without a bead_id', async () => {
  const { status, body } = await postPlace({
    root_dir: workspace,
    bead_id: '',
    expected_revision: 0
  });

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test.each([null, 123, '', '_bad', 'private/path', 'a'.repeat(129)])(
  'rejects malformed request evidence %j before placement',
  async (request_ref) => {
    const result = await postPlace({
      root_dir: workspace,
      bead_id: 'UI-a',
      expected_revision: 0,
      request_ref
    });

    expect(result).toEqual({
      status: 400,
      body: { ok: false, error: 'bad_request' }
    });
    expect(getWorkerRuntime().queueStore.snapshot(workspace).revision).toBe(0);
  }
);

test.each([
  {
    request_ref: 'directive:1.a-b_c',
    impl_entry: 'user@' + 'a'.repeat(40),
    source: 'hermes_directive'
  },
  {
    request_ref: undefined,
    impl_entry: 'user@' + 'a'.repeat(40),
    source: 'entry_choice'
  },
  { request_ref: undefined, impl_entry: 'user@short', source: null }
])(
  'retains only confirmed HTTP placement evidence ($source)',
  async ({ request_ref, impl_entry, source }) => {
    __setUnattachedAdmissionCheckForTest(async (_root, id) => ({
      ok: true,
      issue: { id, metadata: { impl_entry } }
    }));

    const result = await postPlace({
      root_dir: workspace,
      bead_id: 'UI-a',
      expected_revision: 0,
      request_ref,
      request_origin: { source: 'ui_placement', at: 1 }
    });

    expect(result.body.applied).toBe(true);
    const queue = getWorkerRuntime().queueStore.snapshot(workspace);
    expect(queue.request_origins).toEqual(
      source
        ? {
            'UI-a': {
              source,
              at: queue.queue[0].added_at,
              ...(request_ref ? { ref: request_ref } : {})
            }
          }
        : {}
    );
  }
);

test('places a bead and reports the seat it landed in', async () => {
  const { status, body } = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    lane: 's1',
    expected_revision: 0
  });

  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: true,
    lane: 's1',
    index: 0,
    revision: 1
  });
  expect(
    getWorkerRuntime()
      .queueStore.snapshot(workspace)
      .serial_lanes[0].entries.map((entry) => entry.bead_id)
  ).toEqual(['UI-a']);
});

test('reports an admission refusal as a 200 with the reason', async () => {
  __setUnattachedAdmissionCheckForTest(async () => ({
    ok: false,
    reason: 'worker_ineligible'
  }));

  const { status, body } = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    expected_revision: 0
  });

  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: false,
    conflict: false,
    admission_reason: 'worker_ineligible'
  });
  expect(getWorkerRuntime().queueStore.snapshot(workspace).queue).toEqual([]);
});

test('reports a stale expected_revision as a conflict', async () => {
  await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    expected_revision: 0
  });

  const { status, body } = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-b',
    expected_revision: 0
  });

  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: false,
    conflict: true,
    revision: 1
  });
});

test('reports a lane beyond the configured count as rejected', async () => {
  const { status, body } = await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    lane: 's5',
    expected_revision: 0
  });

  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: false,
    conflict: false,
    reason: 'rejected'
  });
});

test('pushes a fresh snapshot to ws subscribers after an http place', async () => {
  const sock = await subscribePlacementSocket();

  await postPlace({
    root_dir: workspace,
    bead_id: 'UI-a',
    expected_revision: 0
  });

  const snapshots = sock.sent
    .map((/** @type {string} */ raw) => JSON.parse(raw))
    .filter(
      (/** @type {any} */ message) => message.type === 'worker-queue-snapshot'
    );
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].payload.queue.revision).toBe(1);
  expect(
    snapshots[0].payload.queue.queue.map((/** @type {any} */ e) => e.bead_id)
  ).toEqual(['UI-a']);
});

/**
 * @param {Record<string, unknown>} body
 * @returns {Promise<{ status: number, body: any }>}
 */
async function postPlaceBundle(body) {
  const response = await fetch(`${base_url}/api/worker/queue/place-bundle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return {
    status: response.status,
    body: await response.json().catch(() => null)
  };
}

test('rejects a place-bundle without expected_revision', async () => {
  const { status, body } = await postPlaceBundle({
    root_dir: workspace,
    lane: 's1',
    binds: [],
    steps: [{ bead_id: 'UI-a', index: 0 }]
  });

  expect(status).toBe(400);
  expect(body).toEqual({ ok: false, error: 'bad_request' });
});

test('applies an HTTP bundle with a stale revision after an unrelated write', async () => {
  const store = getWorkerRuntime().queueStore;
  const before = store.load(workspace);
  store.recordAdmission(workspace, { bead_id: 'UI-a', reason: 'grace_period' });

  const { status, body } = await postPlaceBundle({
    root_dir: workspace,
    lane: 's1',
    binds: [],
    steps: [{ bead_id: 'UI-a', index: 0 }],
    expected_revision: before.revision
  });

  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: true,
    revision: store.snapshot(workspace).revision
  });
  expect(
    store
      .snapshot(workspace)
      .serial_lanes[0].entries.map((entry) => entry.bead_id)
  ).toEqual(['UI-a']);
});

test('places a bundle into the lane and reports the new revision', async () => {
  seedQueueFile({ revision: 3, queue: [{ bead_id: 'UI-x', added_at: 1 }] });

  const { status, body } = await postPlaceBundle({
    root_dir: workspace,
    lane: 's1',
    binds: [],
    steps: [
      { bead_id: 'UI-x', index: 0 },
      { bead_id: 'UI-a', index: 1 }
    ],
    expected_revision: 3
  });

  expect(status).toBe(200);
  expect(body).toEqual({ ok: true, applied: true, revision: 4 });
  expect(
    getWorkerRuntime()
      .queueStore.snapshot(workspace)
      .serial_lanes[0].entries.map((entry) => entry.bead_id)
  ).toEqual(['UI-x', 'UI-a']);
});

test('reports a place-bundle admission refusal with its bead and writes nothing', async () => {
  seedQueueFile({ revision: 3, queue: [{ bead_id: 'UI-x', added_at: 1 }] });
  __setUnattachedAdmissionCheckForTest(async (_root, bead_id) =>
    bead_id === 'UI-a'
      ? { ok: false, reason: 'worker_ineligible' }
      : { ok: true }
  );

  const { status, body } = await postPlaceBundle({
    root_dir: workspace,
    lane: 's1',
    binds: [],
    steps: [
      { bead_id: 'UI-x', index: 0 },
      { bead_id: 'UI-a', index: 1 }
    ],
    expected_revision: 3
  });

  const queue = getWorkerRuntime().queueStore.snapshot(workspace);
  expect(status).toBe(200);
  expect(body).toEqual({
    ok: true,
    applied: false,
    conflict: false,
    admission_reason: 'worker_ineligible',
    bead_id: 'UI-a'
  });
  expect(queue.revision).toBe(3);
  expect(queue.admission).toEqual({});
});

test('pushes a fresh snapshot to ws subscribers after an http place-bundle', async () => {
  const sock = await subscribePlacementSocket();

  await postPlaceBundle({
    root_dir: workspace,
    lane: 's1',
    binds: [],
    steps: [{ bead_id: 'UI-a', index: 0 }],
    expected_revision: 0
  });

  const snapshots = sock.sent
    .map((/** @type {string} */ raw) => JSON.parse(raw))
    .filter(
      (/** @type {any} */ message) => message.type === 'worker-queue-snapshot'
    );
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].payload.queue.revision).toBe(1);
  expect(
    snapshots[0].payload.queue.serial_lanes[0].entries.map(
      (/** @type {any} */ e) => e.bead_id
    )
  ).toEqual(['UI-a']);
});

/**
 * @param {Record<string, unknown>} body
 */
async function postRecommend(body) {
  const response = await fetch(`${base_url}/api/worker/queue/recommend`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return {
    status: response.status,
    body: await response.json().catch(() => null)
  };
}

test.each([[[]], [[42]], [['']]])(
  'rejects malformed recommendation targets %j',
  async (bead_ids) => {
    const result = await postRecommend({ root_dir: workspace, bead_ids });

    expect(result).toEqual({
      status: 400,
      body: { ok: false, error: 'bad_request' }
    });
  }
);

describe('queue recommendation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(async () => {
    if (vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(120_000);
      vi.useRealTimers();
    }
    __setPlacementServiceForTest(null);
  });

  /**
   * @param {import('../placement/wire.js').PlacementWire['placement_status']} placement_status
   * @param {import('../placement/wire.js').PlacementWire['placement_relations']} [placement_relations]
   */
  function projectRecommendation(placement_status, placement_relations = {}) {
    __setPlacementServiceForTest(
      /** @type {any} */ ({
        onFilled: vi.fn(),
        project: () => ({
          placement_status,
          placement_relations,
          placement_progress: { done: 0, total: 0 }
        })
      })
    );
  }

  test('returns the UI payload for one parallel placement at the snapshot revision', async () => {
    projectRecommendation({ 'UI-a': { state: 'ready' } });
    seedQueueFile({ revision: 7 });

    const result = await postRecommend({
      root_dir: workspace,
      bead_ids: ['UI-a', 'UI-a']
    });

    expect(result).toEqual({
      status: 200,
      body: {
        ok: true,
        revision: 7,
        state: 'ready',
        placement_strategy: 'aggressive',
        merge_risks: [],
        request: {
          endpoint: '/place',
          body: placePayload(
            /** @type {any} */ ({ id: 'UI-a', lane: 'parallel', index: 0 }),
            7,
            workspace
          )
        }
      }
    });
  });

  test('reads the saved strategy without accepting a recommendation override', async () => {
    projectRecommendation({ A: { state: 'no_counterpart' } });
    seedQueueFile({ revision: 7, placement_strategy: 'conservative' });

    const result = await postRecommend({
      root_dir: workspace,
      bead_ids: ['A'],
      placement_strategy: 'aggressive'
    });

    expect(result.body).toMatchObject({
      revision: 7,
      placement_strategy: 'conservative',
      merge_risks: []
    });
    expect(result.body.request.body).not.toHaveProperty('placement_strategy');
  });

  test('omits the write request when placing needs a waiting counterpart moved', async () => {
    projectRecommendation(
      { 'UI-a': { state: 'fixed_only' } },
      {
        'UI-a|UI-p': {
          a: 'UI-a',
          b: 'UI-p',
          relation: 'conflict',
          source: 'fixed',
          basis: 'file',
          confidence: null,
          jev_choice: null,
          judged_at: null
        }
      }
    );
    seedQueueFile({ revision: 7, queue: [{ bead_id: 'UI-p', added_at: 1 }] });

    const result = await postRecommend({
      root_dir: workspace,
      bead_ids: ['UI-a']
    });

    expect(result).toEqual({
      status: 200,
      body: {
        ok: true,
        revision: 7,
        state: 'unavailable',
        reason: 'no_placeable_candidate'
      }
    });
  });

  test.each([
    /** @type {const} */ ({ state: 'pending', reason: 'judging' }),
    /** @type {const} */ ({ state: 'unavailable', reason: 'key_missing' })
  ])('omits the write request for $state', async (status) => {
    projectRecommendation({ 'UI-a': status });

    const result = await postRecommend({
      root_dir: workspace,
      bead_ids: ['UI-a']
    });

    expect(result).toEqual({
      status: 200,
      body: { ok: true, revision: 0, ...status }
    });
  });

  test('returns not_candidate after a fresh fill that omits the target', async () => {
    projectRecommendation({});
    vi.spyOn(getWorkerRuntime().runnableCache, 'fillState').mockImplementation(
      () => ({
        filled_at: Date.now(),
        in_flight: false
      })
    );

    const result = await postRecommend({
      root_dir: workspace,
      bead_ids: ['UI-a']
    });

    expect(result).toEqual({
      status: 200,
      body: { ok: true, revision: 0, state: 'not_candidate' }
    });
  });

  test('returns already_placed for a waiting target', async () => {
    projectRecommendation({});
    seedQueueFile({ revision: 7, queue: [{ bead_id: 'UI-a', added_at: 1 }] });

    const result = await postRecommend({
      root_dir: workspace,
      bead_ids: ['UI-a']
    });

    expect(result).toEqual({
      status: 200,
      body: { ok: true, revision: 7, state: 'already_placed' }
    });
  });

  test('omits the write request when the first bundle requires a new lane', async () => {
    projectRecommendation(
      { 'UI-a': { state: 'fixed_only' }, 'UI-b': { state: 'fixed_only' } },
      {
        'UI-a|UI-b': {
          a: 'UI-a',
          b: 'UI-b',
          relation: 'conflict',
          source: 'fixed',
          basis: 'file',
          confidence: null,
          jev_choice: null,
          judged_at: null
        }
      }
    );
    seedQueueFile({
      revision: 7,
      serial_lane_count: 1,
      attempts: {
        'attempt-running': {
          attempt_id: 'attempt-running',
          bead_id: 'UI-r',
          status: 'running',
          serial_lane_id: 's1'
        }
      }
    });

    const result = await postRecommend({
      root_dir: workspace,
      bead_ids: ['UI-a', 'UI-b']
    });

    expect(result).toEqual({
      status: 200,
      body: {
        ok: true,
        revision: 7,
        state: 'unavailable',
        reason: 'lane_growth_needed'
      }
    });
  });
});

const RESOLVE_PROOF = {
  version: 'resolve-v1',
  session: 'session-resolve',
  row: 'UI-failed',
  target: 'UI-fix',
  opening_id: 'opening-one'
};

/**
 * @param {string} root
 * @param {Record<string, unknown>} [patch]
 */
function openResolve(root, patch = {}) {
  const store = getWorkerRuntime().queueStore;
  store.recordInteractiveSession(root, {
    kind: 'resolve',
    provider: 'codex',
    bead_id: RESOLVE_PROOF.row,
    session_id: RESOLVE_PROOF.session,
    opening_id: RESOLVE_PROOF.opening_id,
    pane_id: '%1',
    tmux_session: 'test',
    tmux_window: '1',
    state: 'live',
    launched_at: 1,
    ...patch
  });
  return store;
}

/** @param {string} [session] */
function readResolve(session = RESOLVE_PROOF.session) {
  return fetch(
    `${base_url}/api/worker/resolve-opening?${new URLSearchParams({ session })}`
  );
}

/** @param {Record<string, unknown>} [patch] */
function postResolve(patch = {}) {
  return postPlace({
    root_dir: workspace,
    bead_id: RESOLVE_PROOF.target,
    expected_revision:
      getWorkerRuntime().queueStore.snapshot(workspace).revision,
    resolve_verification: RESOLVE_PROOF,
    ...patch
  });
}

test('reads a resolve opening from another workspace without a root parameter', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-opening-root-'));
  try {
    registerWorkspace({ path: root, database: path.join(root, '.beads') });
    openResolve(root);

    const reply = await readResolve();

    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({
      version: 'resolve-v1',
      session: RESOLVE_PROOF.session,
      root,
      row: RESOLVE_PROOF.row,
      opening_id: RESOLVE_PROOF.opening_id
    });
  } finally {
    removeTempDir(root);
  }
});

test.each([
  ['absent', null],
  ['exiting', { state: 'exiting' }],
  ['settled', { settled_at: 2 }],
  ['deleted', {}]
])('hides a %s resolve opening', async (condition, patch) => {
  if (patch) {
    const store = openResolve(workspace, patch);
    if (condition === 'deleted') {
      store.removeInteractiveSession(workspace, 'UI-failed:resolve');
    }
  }

  const reply = await readResolve();

  expect(reply.status).toBe(404);
  expect(await reply.json()).toEqual({ ok: false, error: 'opening_not_found' });
});

test('rejects a malformed resolve session', async () => {
  const reply = await readResolve('invalid session');

  expect(reply.status).toBe(400);
  expect(await reply.json()).toEqual({ ok: false, error: 'bad_request' });
});

test('reports the resolve opening version to the deployment probe', async () => {
  const reply = await readResolve('repo-ops-deploy-probe');

  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual({ version: 'resolve-v1', revision: null });
});

/**
 * @param {Record<string, unknown>} [metadata]
 * @param {'missing_description'} [refusal]
 */
function allowResolveTarget(
  metadata = { route: 'quick_fix', auto_fix_for: 'UI-failed' },
  refusal
) {
  __setUnattachedAdmissionCheckForTest(async (_root, id) =>
    refusal
      ? { ok: false, reason: refusal, issue: { id, metadata } }
      : { ok: true, issue: { id, metadata } }
  );
}

test.each(['UI-failed', 'repo-op:UI-failed'])(
  'places a repair for %s',
  async (row) => {
    const store = openResolve(workspace, { bead_id: row });
    allowResolveTarget({
      route: 'quick_fix',
      auto_fix_for: 'UI-failed',
      impl_entry: 'user@' + 'a'.repeat(40)
    });

    const result = await postResolve({
      request_ref: 'directive:1',
      resolve_verification: { ...RESOLVE_PROOF, row }
    });

    expect(result.body).toMatchObject({ applied: true });
    expect(store.snapshot(workspace).request_origins).toEqual({});
    expect(
      store.snapshot(workspace).queue.map((entry) => entry.bead_id)
    ).toEqual(['UI-fix']);
  }
);

test.each([
  { row: 'UI-other' },
  { opening_id: 'wrong-opening' },
  { opening_id: undefined },
  { target: 'UI-other' }
])('rejects mismatched resolve proof %j', async (patch) => {
  const store = openResolve(workspace);
  allowResolveTarget();
  const before = store.snapshot(workspace);

  const result = await postResolve({
    resolve_verification: { ...RESOLVE_PROOF, ...patch }
  });

  expect(result.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
  expect(store.snapshot(workspace)).toEqual(before);
});

test.each([
  { route: 'quick_fix', auto_fix_for: 'UI-other' },
  { route: 'spec_backed', auto_fix_for: 'UI-failed' },
  null
])('rejects unmatched target metadata %j', async (metadata) => {
  const store = openResolve(workspace);
  if (metadata) {
    allowResolveTarget(metadata);
  } else {
    __setUnattachedAdmissionCheckForTest(async () => ({
      ok: false,
      reason: 'bd_snapshot_failed'
    }));
  }
  const before = store.snapshot(workspace);

  const result = await postResolve();

  expect(result.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
  expect(store.snapshot(workspace)).toEqual(before);
});

test('reports an admission refusal for valid unreserved resolve proof', async () => {
  const store = openResolve(workspace);
  allowResolveTarget(undefined, 'missing_description');

  const result = await postResolve();

  expect(result.body).toMatchObject({
    applied: false,
    admission_reason: 'missing_description'
  });
  const queue = store.snapshot(workspace);
  expect(queue.queue).toEqual([]);
  expect(queue.admission[RESOLVE_PROOF.target]?.reason).toBe(
    'missing_description'
  );
  expect(
    queue.resolve_openings[RESOLVE_PROOF.session].reservation
  ).toBeUndefined();
});

test('rejects resolve proof reserved for another target before recording an admission refusal', async () => {
  const store = openResolve(workspace);
  allowResolveTarget();
  const reserved = await postResolve();
  expect(reserved.body).toMatchObject({ applied: true });
  allowResolveTarget(undefined, 'missing_description');
  const before = store.snapshot(workspace);

  const result = await postResolve({
    bead_id: 'UI-fix2',
    resolve_verification: { ...RESOLVE_PROOF, target: 'UI-fix2' }
  });

  expect(result.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
  expect(store.snapshot(workspace)).toEqual(before);
});

test('rejects a resolve placement after its window starts exiting', async () => {
  openResolve(workspace, { state: 'exiting' });
  allowResolveTarget();

  const result = await postResolve();

  expect(result.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
});

test('rejects mixing both placement proofs', async () => {
  openResolve(workspace);
  allowResolveTarget();
  verifyAuthoringPlacement.mockResolvedValue(true);

  const result = await postResolve({ authoring_verification: AUTHORING_PROOF });

  expect(result.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
});

test('rejects resolve proof on a bundle', async () => {
  const store = openResolve(workspace);
  allowResolveTarget();

  const result = await postPlaceBundle({
    root_dir: workspace,
    lane: 's1',
    binds: [],
    steps: [{ bead_id: 'UI-fix', index: 0 }],
    expected_revision: store.snapshot(workspace).revision,
    resolve_verification: RESOLVE_PROOF
  });

  expect(result.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
});

test('reuses the reservation for the same target', async () => {
  openResolve(workspace);
  allowResolveTarget();
  await postResolve();

  const result = await postResolve();

  expect(result.body).toMatchObject({ applied: true });
});

test('keeps the first target reserved after placing it', async () => {
  const store = openResolve(workspace);
  allowResolveTarget();
  await postResolve();
  const before = store.snapshot(workspace);

  const result = await postResolve({
    bead_id: 'UI-fix2',
    resolve_verification: { ...RESOLVE_PROOF, target: 'UI-fix2' }
  });

  expect(result.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
  expect(store.snapshot(workspace)).toEqual(before);
});

test('seats a repair linked to two failed rows once and refuses another target', async () => {
  const store = openResolve(workspace);
  __setUnattachedAdmissionCheckForTest(async (_root, id) => ({
    ok: true,
    issue: {
      id,
      status: 'open',
      metadata: { route: 'quick_fix', auto_fix_for: 'UI-failed' },
      dependencies: [
        { id: 'UI-failed', dependency_type: 'discovered-from' },
        { id: 'UI-other', dependency_type: 'discovered-from' }
      ]
    }
  }));

  const first = await postResolve();
  const repeated = await postResolve();
  const other = await postResolve({
    bead_id: 'UI-fix2',
    resolve_verification: { ...RESOLVE_PROOF, target: 'UI-fix2' }
  });

  expect([first, repeated].map((result) => result.body.applied)).toEqual([
    true,
    true
  ]);
  expect(other.body).toMatchObject({
    applied: false,
    reason: 'resolve_verification_invalid'
  });
  expect(store.snapshot(workspace).queue.map((entry) => entry.bead_id)).toEqual(
    ['UI-fix']
  );
});

test('releases the reservation when the queue write rejects a stale revision', async () => {
  openResolve(workspace);
  allowResolveTarget();
  await postResolve({ expected_revision: -1 });

  const result = await postResolve({
    bead_id: 'UI-fix2',
    resolve_verification: { ...RESOLVE_PROOF, target: 'UI-fix2' }
  });

  expect(result.body).toMatchObject({ applied: true });
});

test('seats only one concurrent target across two workspaces', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-target-root-'));
  try {
    registerWorkspace({ path: root, database: path.join(root, '.beads') });
    const store = openResolve(workspace);
    allowResolveTarget();

    const results = await Promise.all([
      postResolve(),
      postResolve({
        root_dir: root,
        expected_revision: store.snapshot(root).revision
      })
    ]);

    expect(results.map((result) => result.body.applied).sort()).toEqual([
      false,
      true
    ]);
    expect(results.find((result) => !result.body.applied)?.body.reason).toBe(
      'resolve_verification_invalid'
    );
  } finally {
    removeTempDir(root);
  }
});

test.each(['UI-fix', 'UI-fix2'])(
  'rechecks the persisted pending reservation for %s after restart',
  async (target) => {
    const store = openResolve(workspace);
    allowResolveTarget();
    const { target: reserved, ...opening } = RESOLVE_PROOF;
    // Model a process stop after the reservation write and before the queue write.
    store.reserveResolvePlacement(
      { ...opening, version: 'resolve-v1', root: workspace },
      workspace,
      reserved
    );
    __resetWorkerRuntimeForTest();

    const result = await postResolve({
      bead_id: target,
      resolve_verification: { ...RESOLVE_PROOF, target }
    });

    expect(result.body).toMatchObject(
      target === reserved
        ? { applied: true }
        : { applied: false, reason: 'resolve_verification_invalid' }
    );
  }
);
