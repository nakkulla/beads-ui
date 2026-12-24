import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const WS = '/tmp/example/discard-abandon-ws';
const BEAD = 'UI-b93d';
const OPERATION = 'discard-abandon';

vi.mock('../registry-watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    getAvailableWorkspaces: () => [{ path: WS }]
  };
});

const { setConnWorkspace } = await import('./context.js');
const { getWorkerRuntime } = await import('../worker/runtime.js');
const { __registerWorkerAttachmentForTest, __resetWorkerAttachmentsForTest } =
  await import('../worker/attach.js');
const handlers = await import('./worker-handlers.js');

/** @type {string} */
let tmp_state;
/** @type {any} */
let store;
/** @type {ReturnType<typeof vi.fn>} */
let forceAbandon;

/**
 * @returns {any}
 */
function fakeSocket() {
  return {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} message */
    send(message) {
      this.sent.push(String(message));
    }
  };
}

/**
 * @param {Record<string, unknown>} payload
 */
async function click(payload) {
  const socket = fakeSocket();
  setConnWorkspace(socket, { root_dir: WS, db_path: '' });
  await handlers.handleWorkerDiscardAbandon(socket, {
    id: 'request-1',
    type: 'worker-discard-abandon',
    payload
  });
  return JSON.parse(socket.sent.at(-1) || 'null');
}

/** Seed one durable failed requested discard. */
function seedFailedOperation() {
  store.createDiscardOperation(WS, {
    expected_revision: store.snapshot(WS).revision,
    operation: {
      operation_id: OPERATION,
      bead_id: BEAD,
      source_snapshot: { repo: '/repo', branch: BEAD }
    }
  });
  store.failDiscardOperation(WS, {
    operation_id: OPERATION,
    expected_phase: 'requested',
    reason: 'archive_failed'
  });
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-discard-abandon-'));
  process.env.XDG_STATE_HOME = tmp_state;
  handlers.__resetWorkerQueueForTest();
  __resetWorkerAttachmentsForTest();
  store = getWorkerRuntime().queueStore;
  forceAbandon = vi.fn(async (operation_id) => {
    store.forceAbandonDiscardOperation(WS, {
      operation_id,
      resume: 'gone',
      done: []
    });
    return { ok: true, operation_id, phase: 'requested', resume: 'gone' };
  });
  __registerWorkerAttachmentForTest(
    WS,
    /** @type {any} */ ({ discardCoordinator: { forceAbandon } })
  );
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  vi.restoreAllMocks();
  handlers.__resetWorkerQueueForTest();
  __resetWorkerAttachmentsForTest();
  removeTempDir(tmp_state);
});

describe('worker-discard-abandon', () => {
  test('rejects an incomplete payload', async () => {
    const reply = await click({ bead_id: BEAD, expected_revision: 0 });

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(forceAbandon).not.toHaveBeenCalled();
  });

  test.each([
    ['an earlier revision', { expected_revision: 0 }],
    ['another Bead', { bead_id: 'UI-other' }]
  ])('asks for a new choice for %s', async (_name, stale) => {
    seedFailedOperation();

    const reply = await click({
      bead_id: BEAD,
      operation_id: OPERATION,
      expected_revision: store.snapshot(WS).revision,
      ...stale
    });

    expect(reply.payload).toMatchObject({
      abandoned: false,
      conflict: true,
      reason: 'selection_changed',
      resume: null
    });
    expect(forceAbandon).not.toHaveBeenCalled();
  });

  test('returns abandonment and excludes it from public projection', async () => {
    seedFailedOperation();

    const reply = await click({
      bead_id: BEAD,
      operation_id: OPERATION,
      expected_revision: store.snapshot(WS).revision
    });

    expect(reply.payload).toMatchObject({
      bead_id: BEAD,
      operation_id: OPERATION,
      abandoned: true,
      conflict: false,
      reason: null,
      resume: 'gone',
      force: { outcome: 'applied', line: '폐기를 포기했습니다' },
      queue: { discard_operations: {} }
    });
  });

  test('carries the step and the reason of an abandonment that failed', async () => {
    seedFailedOperation();
    forceAbandon.mockResolvedValueOnce({
      ok: false,
      reason: 'abandon_persist_failed'
    });

    const reply = await click({
      bead_id: BEAD,
      operation_id: OPERATION,
      expected_revision: store.snapshot(WS).revision
    });

    expect(reply.payload).toMatchObject({
      abandoned: false,
      conflict: false,
      reason: 'abandon_persist_failed',
      force: {
        failure: {
          step: `abandon:discard ${OPERATION}`,
          reason: 'abandon_persist_failed'
        }
      }
    });
  });
});
