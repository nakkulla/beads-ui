import { createServer } from 'node:http';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { projectedResponse } from './__fixtures__/bd-json/projected.js';
import { runBd, runBdJsonProjected } from './bd.js';
import { beadDeferLockKey } from './worker/bead-defer.js';
import { getWorkerRuntime } from './worker/runtime.js';
import { attachWsServer, handleMessage } from './ws.js';
import { targetWorkspaceOf } from './ws/workspace-target.js';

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

// Ensure clean mock state for each test
beforeEach(() => {
  /** @type {import('vitest').Mock} */ (runBd).mockReset();
  /** @type {import('vitest').Mock} */ (runBdJsonProjected).mockReset();
});

function makeStubSocket() {
  return {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      this.sent.push(String(msg));
    }
  };
}

/**
 * @param {import('ws').WebSocketServer} wss
 * @param {import('node:http').Server} server
 */
async function closeSocketServer(wss, server) {
  wss.clients.clear();
  wss.emit('close');

  if (!server.listening) {
    return;
  }

  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve(undefined);
    });
  });
}

describe('ws mutation handlers', () => {
  test('update-status runs bd commands in the current workspace', async () => {
    const server = createServer();
    const { wss } = attachWsServer(server, {
      path: '/ws',
      root_dir: '/repo-a'
    });

    try {
      const mRun = /** @type {import('vitest').Mock} */ (runBd);
      const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
      mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
      mJson.mockResolvedValueOnce(
        projectedResponse(null, {
          code: 0,
          stdoutJson: { id: 'UI-7', status: 'open' }
        })
      );
      mJson.mockResolvedValueOnce(
        projectedResponse(null, {
          code: 0,
          stdoutJson: { id: 'UI-7', status: 'in_progress' }
        })
      );

      const ws = makeStubSocket();
      wss.clients.add(/** @type {any} */ (ws));

      await handleMessage(
        /** @type {any} */ (ws),
        Buffer.from(
          JSON.stringify({
            id: 'r-workspace',
            type: 'update-status',
            payload: { id: 'UI-7', status: 'in_progress' }
          })
        )
      );

      expect(mRun).toHaveBeenCalledWith(
        ['update', 'UI-7', '--status', 'in_progress'],
        expect.objectContaining({ cwd: '/repo-a' })
      );
      expect(mJson).toHaveBeenCalledWith(
        'show',
        ['show', 'UI-7', '--json'],
        expect.objectContaining({ cwd: '/repo-a', expected_id: 'UI-7' })
      );
    } finally {
      await closeSocketServer(wss, server);
    }
  });

  test('update-status validates and returns updated issue', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-7', status: 'open' }
      })
    );
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-7', status: 'in_progress' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r1',
      type: 'update-status',
      payload: { id: 'UI-7', status: 'in_progress' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.status).toBe('in_progress');
  });

  test('update-status accepts resolved', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-8', status: 'in_progress' }
      })
    );
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-8', status: 'resolved' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r1-resolved',
      type: 'update-status',
      payload: { id: 'UI-8', status: 'resolved' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.status).toBe('resolved');
    expect(mRun.mock.calls[0][0]).toEqual([
      'update',
      'UI-8',
      '--status',
      'resolved'
    ]);
  });

  test('update-status refuses a move into deferred with use_defer_dialog', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const ws = makeStubSocket();
    const req = {
      id: 'r1-deferred',
      type: 'update-status',
      payload: { id: 'UI-9', status: 'deferred' }
    };

    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );

    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(false);
    expect(obj.error.code).toBe('use_defer_dialog');
    expect(mRun).not.toHaveBeenCalled();
  });

  test('update-status refuses a move out of deferred with use_defer_dialog', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-9', status: 'deferred' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r1-undefer',
      type: 'update-status',
      payload: { id: 'UI-9', status: 'open' }
    };

    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );

    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(false);
    expect(obj.error.code).toBe('use_defer_dialog');
    expect(obj.error.message).toContain('open');
    expect(mRun).not.toHaveBeenCalled();
  });

  test('update-status writes nothing when the current status cannot be read', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mJson.mockResolvedValueOnce({
      ok: false,
      error: { code: 'bd_exit_error', message: 'boom' }
    });
    const ws = makeStubSocket();
    const req = {
      id: 'r1-unreadable',
      type: 'update-status',
      payload: { id: 'UI-9', status: 'open' }
    };

    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );

    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(false);
    expect(obj.error.code).toBe('bd_error');
    expect(mRun).not.toHaveBeenCalled();
  });

  test('update-status reads the current status only after the bead defer lock is released', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mJson.mockResolvedValue(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-9', status: 'deferred' }
      })
    );
    const ws = makeStubSocket();
    const release = await getWorkerRuntime().locks.acquire(
      beadDeferLockKey(
        targetWorkspaceOf(/** @type {any} */ (ws), {}) ?? '',
        'UI-9'
      )
    );
    const pending = handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(
        JSON.stringify({
          id: 'r1-locked',
          type: 'update-status',
          payload: { id: 'UI-9', status: 'open' }
        })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reads_while_held = mJson.mock.calls.length;
    release();

    await pending;

    expect(reads_while_held).toBe(0);
    expect(JSON.parse(ws.sent[ws.sent.length - 1]).error.code).toBe(
      'use_defer_dialog'
    );
    expect(mRun).not.toHaveBeenCalled();
  });

  test('update-status invalid payload yields bad_request', async () => {
    const ws = makeStubSocket();
    const req = {
      id: 'r2',
      type: 'update-status',
      payload: { id: 'UI-7', status: 'bogus' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(false);
    expect(obj.error.code).toBe('bad_request');
  });

  test('update-priority success path', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-7', priority: 1 }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r3',
      type: 'update-priority',
      payload: { id: 'UI-7', priority: 1 }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.priority).toBe(1);
  });

  test('update-priority invalid payload yields bad_request', async () => {
    const ws = makeStubSocket();
    const req = {
      id: 'r3bad',
      type: 'update-priority',
      payload: { id: 'UI-7', priority: 9 }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(false);
    expect(obj.error && obj.error.code).toBe('bad_request');
  });

  test('edit-text title success', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-7', title: 'New' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r4',
      type: 'edit-text',
      payload: { id: 'UI-7', field: 'title', value: 'New' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.title).toBe('New');
  });

  // update-type removed; no server handler remains

  test('update-assignee validates and returns updated issue', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, { code: 0, stdoutJson: { id: 'UI-2' } })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'rua',
      type: /** @type {any} */ ('update-assignee'),
      payload: { id: 'UI-2', assignee: 'max' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const call = mRun.mock.calls[mRun.mock.calls.length - 1];
    expect(call[0][0]).toBe('update');
    expect(call[0].includes('--assignee')).toBe(true);
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.id).toBe('UI-2');
  });

  test('update-assignee allows clearing with empty string', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, { code: 0, stdoutJson: { id: 'UI-31' } })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'rua2',
      type: /** @type {any} */ ('update-assignee'),
      payload: { id: 'UI-31', assignee: '' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const call = mRun.mock.calls[mRun.mock.calls.length - 1];
    expect(call[0]).toEqual(['update', 'UI-31', '--assignee', '']);
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.id).toBe('UI-31');
  });

  test('edit-text acceptance success', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-7', acceptance: 'Done when...' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r4a',
      type: 'edit-text',
      payload: { id: 'UI-7', field: 'acceptance', value: 'Done when...' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.acceptance).toBe('Done when...');
    // Verify correct flag mapping for acceptance
    expect(mRun.mock.calls[0][0]).toEqual([
      'update',
      'UI-7',
      '--acceptance-criteria',
      'Done when...'
    ]);
  });

  test('edit-text notes success', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-12', notes: 'Some note' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r4n',
      type: 'edit-text',
      payload: { id: 'UI-12', field: 'notes', value: 'Some note' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.notes).toBe('Some note');
    // Verify correct flag mapping for notes
    expect(mRun.mock.calls[0][0]).toEqual([
      'update',
      'UI-12',
      '--notes',
      'Some note'
    ]);
  });

  test('edit-text description success and flag mapping', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-7', description: 'New desc' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r4b',
      type: 'edit-text',
      payload: { id: 'UI-7', field: 'description', value: 'New desc' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    // Verify bd call flag mapping
    const call = mRun.mock.calls[mRun.mock.calls.length - 1][0];
    expect(call).toEqual(['update', 'UI-7', '--description', 'New desc']);
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.description).toBe('New desc');
  });

  test('edit-text design success and flag mapping', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-8', design: 'New design' }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r4d',
      type: 'edit-text',
      payload: { id: 'UI-8', field: 'design', value: 'New design' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const call = mRun.mock.calls[mRun.mock.calls.length - 1][0];
    expect(call).toEqual(['update', 'UI-8', '--design', 'New design']);
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.design).toBe('New design');
  });

  test('dep-add returns updated issue (view_id)', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    const mJson = /** @type {import('vitest').Mock} */ (runBdJsonProjected);
    mRun.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    mJson.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-7', dependencies: [] }
      })
    );
    const ws = makeStubSocket();
    const req = {
      id: 'r5',
      type: 'dep-add',
      payload: { a: 'UI-7', b: 'UI-1', view_id: 'UI-7' }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload.id).toBe('UI-7');
  });

  test('dep-remove bad payload yields bad_request', async () => {
    const ws = makeStubSocket();
    const req = { id: 'r6', type: 'dep-remove', payload: { a: '' } };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(false);
    expect(obj.error.code).toBe('bad_request');
  });

  test('create-issue acks on success', async () => {
    const mRun = /** @type {import('vitest').Mock} */ (runBd);
    mRun.mockResolvedValueOnce({ code: 0, stdout: 'UI-99', stderr: '' });
    const ws = makeStubSocket();
    const req = {
      id: 'r7',
      type: 'create-issue',
      payload: {
        title: 'New item',
        type: 'task',
        priority: 2,
        description: 'x'
      }
    };
    await handleMessage(
      /** @type {any} */ (ws),
      Buffer.from(JSON.stringify(req))
    );
    const obj = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(obj.ok).toBe(true);
    expect(obj.payload && obj.payload.created).toBe(true);
  });
});
