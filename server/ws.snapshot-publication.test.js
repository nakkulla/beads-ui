import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { projectedResponse } from './__fixtures__/bd-json/projected.js';
import { runBdJsonProjected } from './bd.js';
import {
  __resetWorkspaceSnapshotRuntimeForTest,
  requestWorkspaceSnapshot,
  signalWorkspaceSnapshotMutation
} from './workspace-snapshot-runtime.js';
import {
  __resetRegistriesForTest,
  attachWsServer,
  handleMessage,
  scheduleListRefresh
} from './ws.js';
import { setConnWorkspace } from './ws/context.js';
import { triggerMutationRefreshOnce } from './ws/refresh.js';

// The workspace effect gate has its own tests; these state an open gate rather
// than probing the live bd binary.
vi.mock('./bd-effect-gate.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    requireBdJsonCapabilityForWorkspace: async () => ({ ok: true })
  };
});

vi.mock('./bd.js', () => ({ runBdJsonProjected: vi.fn(), runBd: vi.fn() }));

// The async git warm has its own tests. Publication ordering here runs on fake
// timers, which cannot advance real child-process I/O, so the projection would
// never reach its publish step; a null context sends enrichment down the same
// synchronous path this file has always exercised.
vi.mock('./workflow-enrich.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    warmWorkflowProbes: async () => null
  };
});

const ALL_ARGS = [
  'list',
  '--json',
  '--tree=false',
  '--all',
  '--limit',
  '0',
  '--include-gates'
];
const READY_ARGS = ['ready', '--explain', '--limit', '0', '--json'];

beforeEach(() => {
  vi.useFakeTimers();
  __resetRegistriesForTest();
  __resetWorkspaceSnapshotRuntimeForTest();
  /** @type {import('vitest').Mock} */ (runBdJsonProjected).mockImplementation(
    async (command_family, args) => {
      if (args[0] === 'version') {
        return projectedResponse(null, {
          code: 0,
          stdoutJson: {
            version: '1.2.0-fork.1',
            commit: '6da490c1b54ed410150422380bb91fcf6f910bfa'
          }
        });
      }
      if (args[0] === 'list') {
        return projectedResponse(null, {
          code: 0,
          stdoutJson: [{ id: 'A', status: 'open', dependencies: [] }]
        });
      }
      return projectedResponse(null, {
        code: 0,
        stdoutJson: { ready: [], blocked: [] }
      });
    }
  );
});

afterEach(() => {
  __resetRegistriesForTest();
  __resetWorkspaceSnapshotRuntimeForTest();
  vi.useRealTimers();
});

/**
 * @returns {{ sent: string[], readyState: number, OPEN: number, send: (message: string) => void }}
 */
function makeSocket() {
  return {
    sent: [],
    readyState: 1,
    OPEN: 1,
    send(message) {
      this.sent.push(String(message));
    }
  };
}

/**
 * @param {object} ws
 * @param {string} id
 * @param {string} type
 */
async function subscribeList(ws, id, type) {
  await handleMessage(
    /** @type {any} */ (ws),
    Buffer.from(
      JSON.stringify({
        id,
        type: 'subscribe-list',
        payload: { id, type }
      })
    )
  );
}

describe('workspace snapshot publication', () => {
  test('delivers the first list during continuous refreshes', async () => {
    const { wss } = attachWsServer(createServer(), { path: '/ws' });
    const ws = makeSocket();
    wss.clients.add(/** @type {any} */ (ws));
    /** @type {Array<(version: number) => void>} */
    const lists = [];
    vi.mocked(runBdJsonProjected).mockImplementation(async (family) => {
      if (family === 'list') {
        return new Promise((resolve) => {
          lists.push((version) =>
            resolve(
              projectedResponse(null, {
                code: 0,
                stdoutJson: [{ id: 'A', status: 'closed', updated_at: version }]
              })
            )
          );
        });
      }
      return projectedResponse(null, {
        code: 0,
        stdoutJson: { ready: [], blocked: [] }
      });
    });
    const events = () => ws.sent.map((message) => JSON.parse(message));

    const subscription = subscribeList(ws, 'done', 'closed-issues');
    await vi.advanceTimersByTimeAsync(0);
    signalWorkspaceSnapshotMutation(process.cwd());
    const worker = vi.fn();
    const pending = requestWorkspaceSnapshot(process.cwd(), 'mutation').then(
      worker
    );
    lists[0](1);
    await vi.advanceTimersByTimeAsync(0);

    expect(events()).toMatchObject([
      {
        type: 'snapshot',
        payload: { revision: 1, issues: [{ id: 'A', updated_at: 1 }] }
      },
      { type: 'subscribe-list', ok: true }
    ]);
    await subscription;
    signalWorkspaceSnapshotMutation(process.cwd());
    lists[1](2);
    await vi.advanceTimersByTimeAsync(0);
    expect(worker).not.toHaveBeenCalled();
    lists[2](3);
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(worker).toHaveBeenCalledWith(
      expect.objectContaining({
        fresh: true,
        snapshot: expect.objectContaining({ generation: 3 })
      })
    );
    expect(events().slice(2)).toMatchObject([
      {
        type: 'upsert',
        payload: { revision: 2, issue: { id: 'A', updated_at: 3 } }
      }
    ]);
    expect(lists).toHaveLength(3);
  });

  test('delivers the last complete change when the next refresh fails', async () => {
    const { wss } = attachWsServer(createServer(), { path: '/ws' });
    const ws = makeSocket();
    wss.clients.add(/** @type {any} */ (ws));
    let version = 0;
    vi.mocked(runBdJsonProjected).mockImplementation(async (family) => {
      if (family !== 'list') {
        return projectedResponse(null, {
          code: 0,
          stdoutJson: { ready: [], blocked: [] }
        });
      }
      version += 1;
      if (version === 3) {
        return projectedResponse(null, { code: 1, stderr: 'unavailable' });
      }
      signalWorkspaceSnapshotMutation(process.cwd());
      return projectedResponse(null, {
        code: 0,
        stdoutJson: [{ id: 'A', status: 'open', updated_at: version }]
      });
    });

    await subscribeList(ws, 'all', 'all-issues');
    await vi.advanceTimersByTimeAsync(0);

    expect(version).toBe(3);
    expect(ws.sent.map((message) => JSON.parse(message))).toMatchObject([
      { type: 'snapshot', payload: { issues: [{ updated_at: 1 }] } },
      { type: 'subscribe-list', ok: true },
      { type: 'upsert', payload: { issue: { updated_at: 2 } } }
    ]);
  });

  test('sends one empty snapshot per subscriber when a trailing list is also empty', async () => {
    const { wss } = attachWsServer(createServer(), { path: '/ws' });
    const clients = [makeSocket(), makeSocket()];
    for (const ws of clients) {
      wss.clients.add(/** @type {any} */ (ws));
    }
    vi.mocked(runBdJsonProjected).mockImplementationOnce(async () => {
      signalWorkspaceSnapshotMutation(process.cwd());
      return projectedResponse(null, { code: 0, stdoutJson: [] });
    });

    await Promise.all(
      clients.map((ws) => subscribeList(ws, 'done', 'closed-issues'))
    );
    await vi.advanceTimersByTimeAsync(0);

    for (const ws of clients) {
      expect(ws.sent.map((message) => JSON.parse(message).type)).toEqual([
        'snapshot',
        'subscribe-list'
      ]);
    }
  });

  test('does not attach a subscription cancelled during its first read', async () => {
    const { wss } = attachWsServer(createServer(), {
      path: '/ws',
      refresh_debounce_ms: 0
    });
    const ws = makeSocket();
    wss.clients.add(/** @type {any} */ (ws));
    /** @type {() => void} */
    let finish = () => {};
    vi.mocked(runBdJsonProjected).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve(projectedResponse(null, { code: 0, stdoutJson: [] }));
        })
    );
    const subscription = subscribeList(ws, 'all', 'all-issues');
    await vi.advanceTimersByTimeAsync(0);

    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(
        JSON.stringify({
          id: 'cancel',
          type: 'unsubscribe-list',
          payload: { id: 'all' }
        })
      )
    );
    finish();
    await subscription;
    scheduleListRefresh('watcher', process.cwd());
    await vi.advanceTimersByTimeAsync(0);

    expect(ws.sent.map((message) => JSON.parse(message).type)).not.toContain(
      'snapshot'
    );
  });

  test('runs one watcher generation for multiple active specs', async () => {
    const server = createServer();
    const { wss } = attachWsServer(server, {
      path: '/ws',
      refresh_debounce_ms: 0
    });
    const ws = makeSocket();
    wss.clients.add(/** @type {any} */ (ws));

    await subscribeList(ws, 'all', 'all-issues');
    await subscribeList(ws, 'ready', 'ready-issues');
    await subscribeList(ws, 'progress', 'in-progress-issues');

    /** @type {import('vitest').Mock} */ (runBdJsonProjected).mockClear();

    scheduleListRefresh('watcher');
    await vi.advanceTimersByTimeAsync(0);

    expect(runBdJsonProjected).toHaveBeenCalledTimes(2);
    expect(
      /** @type {import('vitest').Mock} */ (runBdJsonProjected).mock.calls.map(
        (call) => call[1]
      )
    ).toEqual([ALL_ARGS, READY_ARGS]);
  });

  test('publishes only one trailing Board generation after an in-flight mutation', async () => {
    const server = createServer();
    const { wss } = attachWsServer(server, {
      path: '/ws',
      refresh_debounce_ms: 0
    });
    const ws = makeSocket();
    wss.clients.add(/** @type {any} */ (ws));
    await subscribeList(ws, 'board', 'all-issues');
    /** @type {import('vitest').Mock} */ (runBdJsonProjected).mockClear();
    ws.sent = [];

    /** @type {Array<(value: unknown) => void>} */
    const resolvers = [];
    /** @type {import('vitest').Mock} */ (
      runBdJsonProjected
    ).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    /** @type {import('vitest').Mock} */ (
      runBdJsonProjected
    ).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    /** @type {import('vitest').Mock} */ (
      runBdJsonProjected
    ).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    /** @type {import('vitest').Mock} */ (
      runBdJsonProjected
    ).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );

    scheduleListRefresh('poll');
    await vi.advanceTimersByTimeAsync(0);
    signalWorkspaceSnapshotMutation(process.cwd());
    resolvers[0](
      projectedResponse(null, {
        code: 0,
        stdoutJson: [{ id: 'PRE', status: 'open', dependencies: [] }]
      })
    );
    resolvers[1](
      projectedResponse(null, {
        code: 0,
        stdoutJson: { ready: [], blocked: [] }
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    resolvers[2](
      projectedResponse(null, {
        code: 0,
        stdoutJson: [{ id: 'POST', status: 'open', dependencies: [] }]
      })
    );
    resolvers[3](
      projectedResponse(null, {
        code: 0,
        stdoutJson: { ready: [], blocked: [] }
      })
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(runBdJsonProjected).toHaveBeenCalledTimes(4);
    const upserts = ws.sent
      .map((message) => JSON.parse(message))
      .filter((message) => message.type === 'upsert')
      .map((message) => message.payload.issue.id);
    expect(upserts).toEqual(['POST']);
  });

  test('waits for B trailing snapshot after a watcher resolves A global mutation gate', async () => {
    const server = createServer();
    const { wss } = attachWsServer(server, {
      path: '/ws',
      refresh_debounce_ms: 0
    });
    const A = makeSocket();
    const B = makeSocket();
    setConnWorkspace(/** @type {any} */ (A), {
      root_dir: '/workspace/a',
      db_path: '/workspace/a/.beads/beads.db'
    });
    setConnWorkspace(/** @type {any} */ (B), {
      root_dir: '/workspace/b',
      db_path: '/workspace/b/.beads/beads.db'
    });
    wss.clients.add(/** @type {any} */ (A));
    wss.clients.add(/** @type {any} */ (B));
    /** @type {import('vitest').Mock} */ (
      runBdJsonProjected
    ).mockImplementation(async (command_family, args) => {
      if (args[0] === 'version') {
        return projectedResponse(null, {
          code: 0,
          stdoutJson: {
            version: '1.2.0-fork.1',
            commit: '6da490c1b54ed410150422380bb91fcf6f910bfa'
          }
        });
      }
      if (args[0] === 'list') {
        return projectedResponse(null, {
          code: 0,
          stdoutJson: [{ id: 'INITIAL', status: 'open', dependencies: [] }]
        });
      }
      return projectedResponse(null, {
        code: 0,
        stdoutJson: { ready: [], blocked: [] }
      });
    });
    await subscribeList(B, 'board', 'all-issues');
    /** @type {import('vitest').Mock} */ (runBdJsonProjected).mockClear();
    B.sent = [];

    /** @type {Array<(value: unknown) => void>} */
    const resolvers = [];
    /** @type {import('vitest').Mock} */ (
      runBdJsonProjected
    ).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );

    scheduleListRefresh('poll');
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(2);

    triggerMutationRefreshOnce(/** @type {any} */ (A), 500);
    scheduleListRefresh('watcher', '/workspace/b');
    resolvers[0](
      projectedResponse(null, {
        code: 0,
        stdoutJson: [{ id: 'PRE', status: 'open', dependencies: [] }]
      })
    );
    resolvers[1](
      projectedResponse(null, {
        code: 0,
        stdoutJson: { ready: [], blocked: [] }
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(4);

    resolvers[2](
      projectedResponse(null, {
        code: 0,
        stdoutJson: [{ id: 'POST', status: 'open', dependencies: [] }]
      })
    );
    resolvers[3](
      projectedResponse(null, {
        code: 0,
        stdoutJson: { ready: [], blocked: [] }
      })
    );
    await vi.advanceTimersByTimeAsync(0);

    const upserts = B.sent
      .map((message) => JSON.parse(message))
      .filter((message) => message.type === 'upsert')
      .map((message) => message.payload.issue.id);
    expect(upserts).toEqual(['POST']);
  });
});
