import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  assembleMonitorPipeline,
  assembleWorkerQueue,
  splitMonitorPipeline,
  splitWorkerQueue
} from '../../app/data/keyed-patch.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { normalizeIssueList } from '../list-adapters.js';
import { sharedVisibleWorkspacesStore } from '../visible-workspaces-store.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import {
  difficultyProjection,
  handleDifficulty
} from './difficulty-handlers.js';
import { buildMonitorPipeline } from './monitor-handlers.js';

const REVISION = 'b'.repeat(40);
const shared = { version: 1, owner: 'design', origin: 'A-1', task: 'execute' };
const proposal = {
  id: 'a'.repeat(32),
  source: 'jev',
  at: '2026-12-15T00:00:00Z',
  revision: REVISION,
  rubric_version: 1,
  status: 'rated',
  scores: {
    requirements: 0,
    diagnosis: 0,
    impact: 1,
    state: 0,
    verification: 0,
    failure: 0
  },
  floors: [],
  total: 1,
  reason: 'Covered by tests',
  grade: 'simple'
};
let root_dir = '';
/** @type {any} */
let issue;
const sendToProvider = vi.fn();
const resolveMember = vi.fn();
const write = vi.fn();
const readSettings = vi.fn();
const readSnapshot = vi.fn();
vi.mock('node:child_process', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  execFile: (
    /** @type {string} */ command,
    /** @type {string[]} */ args,
    /** @type {any} */ opts,
    /** @type {any} */ callback
  ) => {
    if (command !== 'python3' || args[1] !== 'jev') {
      throw Error('unexpected command');
    }
    return {
      stdin: {
        on() {},
        end(/** @type {string} */ data) {
          sendToProvider(JSON.parse(data));
          callback(null, JSON.stringify({ status: 'rated', record: proposal }));
        }
      }
    };
  }
}));
vi.mock('../workspace-snapshot-runtime.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  requestWorkspaceSnapshot: (/** @type {string} */ root) => readSnapshot(root),
  signalWorkspaceSnapshotMutation: () => {}
}));
vi.mock('../registry-watcher.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  getAvailableWorkspaces: () => [
    { path: root_dir },
    { path: join(root_dir, 'other') }
  ]
}));
vi.mock('../worker/shared-spec.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  resolveSharedSpec: () => resolveMember()
}));
vi.mock('../bd-effect-gate.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  requireBdJsonCapabilityForWorkspace: async () => ({ ok: true })
}));
vi.mock('./refresh.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  scheduleListRefresh: () => {}
}));
vi.mock('./context.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  kvGetJsonAtRoot: (/** @type {string} */ root) => readSettings(root),
  runBdJsonProjectedInWorkspace: async () => ({
    ok: true,
    data: {
      ...structuredClone(issue),
      dependencies: [],
      dependents: [],
      updated_at: '2026-12-15T09:00:00+09:00'
    }
  }),
  runBdInWorkspace: async (
    /** @type {any} */ ws,
    /** @type {string[]} */ args
  ) => {
    write(args);
    for (const [index, arg] of args.entries()) {
      if (arg === '--set-metadata-json') {
        const pair = args[index + 1];
        const sep = pair.indexOf('=');
        issue.metadata[pair.slice(0, sep)] = JSON.parse(pair.slice(sep + 1));
      } else if (arg === '--unset-metadata') {
        delete issue.metadata[args[index + 1]];
      }
    }
    return { code: 0 };
  }
}));
beforeEach(() => {
  root_dir = mkdtempSync(join(tmpdir(), 'difficulty-ws-'));
  vi.stubEnv('XDG_STATE_HOME', root_dir);
  __resetWorkerRuntimeForTest();
  issue = {
    id: 'B-1',
    title: 'Add a list',
    issue_type: 'task',
    priority: 1,
    status: 'open',
    updated_at: '2026-12-15T00:00:00Z',
    metadata: { route: 'spec_backed', shared_spec: shared }
  };
  resolveMember.mockReset().mockResolvedValue({ revision: REVISION });
  readSettings
    .mockReset()
    .mockResolvedValue({ ok: true, value: { schema: 1 } });
  readSnapshot.mockReset().mockImplementation(async () => ({
    ok: true,
    snapshot: { all: normalizeIssueList([structuredClone(issue)]) }
  }));
  sendToProvider.mockReset();
  write.mockReset();
});
afterEach(() => {
  sharedVisibleWorkspacesStore().__clearCacheForTest();
  __resetWorkerRuntimeForTest();
  vi.unstubAllEnvs();
  removeTempDir(root_dir);
});
/** @param {any} payload */
async function request(payload = {}) {
  /** @type {any} */
  let reply;
  const ws = /** @type {any} */ ({
    OPEN: 1,
    readyState: 1,
    send(/** @type {string} */ body) {
      reply = JSON.parse(body);
    }
  });
  await handleDifficulty(ws, {
    id: 'job',
    type: payload.action ? 'difficulty-action' : 'difficulty-preview',
    payload: { ...payload, root_dir }
  });
  expect(reply.ok).toBe(true);
  return reply.payload;
}
test('previews only verified classifications with empty acceptance criteria and never sends on read', async () => {
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: {
      ...proposal,
      classification: {
        work: ['visual_acceptance'],
        verification: 'judgment',
        risks: ['authorization'],
        deliverable: 'change'
      }
    },
    history: []
  };

  const [first, again] = await Promise.all([
    request({ id: issue.id }),
    request({ id: issue.id })
  ]);

  const fields = first.groups[0].rows[0].fields;
  expect(fields).toMatchObject({
    summary: expect.stringContaining('visual_acceptance'),
    verification: expect.stringContaining('judgment'),
    risks: expect.stringContaining('authorization')
  });
  expect(JSON.stringify(fields)).not.toContain(issue.title);
  expect(again.groups[0].rows[0].fields).toEqual(fields);
  expect(sendToProvider).not.toHaveBeenCalled();
});

test('skips hidden roots before monitor preview reads while keeping the current worker and policy scope', async () => {
  const other = join(root_dir, 'other');
  sharedVisibleWorkspacesStore().setVisibility(root_dir, false);

  const monitor = await request({ all: true });

  expect(readSettings.mock.calls).toEqual([[other]]);
  expect(readSnapshot.mock.calls).toEqual([[other]]);
  expect(monitor.groups).toMatchObject([{ root_dir: other }]);
  expect((await request()).groups).toMatchObject([{ root_dir }]);
  expect((await request({ all: true, policy: true })).groups).toMatchObject([
    { root_dir, policy: {} },
    { root_dir: other, policy: {} }
  ]);
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('skips shared revision reads for existing ratings before projecting open and active candidates', async () => {
  const existing = [
    proposal,
    { ...proposal, revision: 'c'.repeat(40) },
    {
      ...proposal,
      status: 'pending',
      grade: null,
      total: null,
      scores: { ...proposal.scores, impact: null }
    }
  ];
  const manual = {
    schema_version: 1,
    id: proposal.id,
    at: proposal.at,
    revision: REVISION,
    source: 'manual',
    grade: 'expert'
  };
  const all = normalizeIssueList([
    { ...issue, metadata: {} },
    { ...issue, metadata: {}, id: 'B-2', status: 'in_progress' },
    ...existing.map((current, index) => ({
      ...issue,
      id: 'R-' + index,
      metadata: {
        ...issue.metadata,
        issue_difficulty: { schema_version: 1, current, history: [] }
      }
    })),
    {
      ...issue,
      id: 'M-1',
      metadata: { ...issue.metadata, difficulty_manual: manual }
    },
    { ...issue, id: 'C-1', status: 'closed' }
  ]);
  readSnapshot.mockResolvedValue({ ok: true, snapshot: { all } });

  const preview = await request();

  expect(resolveMember).not.toHaveBeenCalled();
  expect(preview.groups[0].rows).toMatchObject([
    { id: 'B-1', difficulty: { status: 'unrated' }, editable: true },
    { id: 'B-2', difficulty: { status: 'unrated' }, editable: true }
  ]);
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('reports unreadable ratings without probing them or losing other visible workspaces', async () => {
  issue.metadata.issue_difficulty = { schema_version: 1, current: null };
  readSnapshot.mockResolvedValueOnce({ ok: false });

  const preview = await request({ all: true });

  expect(preview.groups).toMatchObject([
    { root_dir, error: 'read_error' },
    {
      rows: [
        {
          id: issue.id,
          difficulty: { status: 'read_error' },
          fields: null,
          editable: false
        }
      ]
    }
  ]);
  expect(resolveMember).not.toHaveBeenCalled();
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('denies monitor submission when the workspace was hidden after preview', async () => {
  const first = (await request({ all: true })).groups[0].rows[0];
  sharedVisibleWorkspacesStore().setVisibility(root_dir, false);

  const result = await request({
    action: 'submit',
    bulk: 'monitor',
    confirmed: true,
    id: issue.id,
    request_id: 'hidden',
    version: first.version
  });

  expect(result.status).toBe('denied');
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('rejects bulk rerating even with a matching individual preview version', async () => {
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: proposal,
    history: []
  };
  const row = (await request({ id: issue.id })).groups[0].rows[0];

  const result = await request({
    action: 'submit',
    bulk: 'worker',
    confirmed: true,
    id: issue.id,
    request_id: 'bulk',
    version: row.version
  });

  expect(result.status).toBe('failed');
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('lets a verified shared member preview, pin and replace a rating through projected list and show replies', async () => {
  const first = (await request()).groups[0].rows[0];
  expect(first.revision).toBe(REVISION);
  expect(first.fields.summary).toContain('미상');
  expect(first.fields.verification).toContain('미상');
  expect(JSON.stringify(first.fields)).not.toContain(issue.title);
  expect(sendToProvider).not.toHaveBeenCalled();
  const pin = await request({
    action: 'manual',
    grade: 'expert',
    id: issue.id,
    version: first.version,
    request_id: 'manual'
  });
  const second = (await request({ id: issue.id })).groups[0].rows[0];
  const target = {
    id: issue.id,
    request_id: 'rate',
    replace_manual: true,
    version: second.version
  };

  const result = await request({
    ...target,
    action: 'submit',
    confirmed: true
  });
  const applied = await request({ ...target, action: 'apply' });

  expect(pin.status).toBe('applied');
  expect(second.difficulty.rating_source).toBe('manual');
  expect(result.proposed.grade).toBe('simple');
  expect(applied.status).toBe('applied');
  expect(issue.metadata.issue_difficulty.current).toEqual(proposal);
  expect(issue.metadata.difficulty_manual).toBeUndefined();
  expect(write).toHaveBeenCalledTimes(2);
  expect(sendToProvider).toHaveBeenCalledTimes(1);
});
test('withholds unverified shared targets without losing independent preview rows', async () => {
  resolveMember.mockRejectedValue(Error('unverified'));

  const preview = await request();

  expect(preview.groups[0].rows[0]).toMatchObject({
    editable: false,
    fields: null
  });
  expect(sendToProvider).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
test('preserves verified member assignment and execution records in worker and monitor wire formats without probes', () => {
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: proposal,
    history: []
  };
  issue.shared_group = {
    shared_spec_version: 1,
    origin: 'A-1',
    owner: 'design',
    revision: REVISION,
    members: [
      {
        id: 'B-1',
        anchor: 'execute',
        revision: REVISION,
        status: 'open',
        reason: ''
      }
    ]
  };
  const base = getWorkerRuntime().queueStore.snapshot(root_dir);
  const projection = difficultyProjection(root_dir, base, [issue]);
  const queue = {
    ...base,
    ...projection,
    queue: [{ bead_id: issue.id }],
    attempts: {
      old: {
        attempt_id: 'old',
        bead_id: issue.id,
        status: 'completed',
        difficulty: { source: 'manual' }
      }
    }
  };
  const workspaces = buildMonitorPipeline({
    listWorkspaces: () => [{ path: root_dir }],
    listHidden: () => [],
    snapshotFor: () => queue,
    titleCache: () => null,
    runnableFor: () => [],
    sessionActiveFor: () => [],
    deferredFor: () => []
  });
  const worker = assembleWorkerQueue(splitWorkerQueue({ root_dir, queue }));
  const monitor = assembleMonitorPipeline(
    splitMonitorPipeline({ workspaces, workspaces_state: [] })
  );

  for (const row of [worker.queue, monitor.workspaces[0]]) {
    expect(JSON.parse(JSON.stringify(row))).toMatchObject({
      difficulty_supported: true,
      difficulty_assignments: {
        'B-1': { grade: 'simple', rating_source: 'jev' }
      },
      attempts: { old: { difficulty: { source: 'manual' } } }
    });
  }
  expect(resolveMember).not.toHaveBeenCalled();
});
