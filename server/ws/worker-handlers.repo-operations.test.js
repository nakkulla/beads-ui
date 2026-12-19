/**
 * The ws contract of the running verify/deploy 취소 click (UI-v474): the
 * transport refuses a request without explicit confirmation, hands the
 * confirmed identity to the attachment's coordinator, relays its reason, and
 * projects what the row needs to offer and follow the cancel. The coordinator
 * is faked — `server/worker/repo-operation-coordinator.test.js` owns the
 * identity, ownership and settlement judgments.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const WS = '/tmp/example/repo-operation-cancel-ws';

vi.mock('../registry-watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    getAvailableWorkspaces: () => [{ path: WS }]
  };
});

const { setConnWorkspace } = await import('./context.js');
const { __registerWorkerAttachmentForTest, __resetWorkerAttachmentsForTest } =
  await import('../worker/attach.js');
const handlers = await import('./worker-handlers.js');

/** @type {string} */
let tmp_state;

/**
 * @returns {any}
 */
function fakeSocket() {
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
 * @param {Record<string, unknown>} payload
 */
async function cancelClick(payload) {
  const sock = fakeSocket();
  setConnWorkspace(sock, { root_dir: WS, db_path: '' });
  await handlers.handleWorkerRepoOperationCancelRunning(sock, {
    id: 'c1',
    type: 'worker-repo-operation-cancel-running',
    payload
  });
  return JSON.parse(/** @type {string[]} */ (sock.sent).at(-1) || 'null');
}

/**
 * @param {(input: any) => Promise<any>} cancelRunning
 */
function attachCoordinator(cancelRunning) {
  const fn = vi.fn(cancelRunning);
  __registerWorkerAttachmentForTest(
    WS,
    /** @type {any} */ ({ repoOperationCoordinator: { cancelRunning: fn } })
  );
  return fn;
}

const CONFIRMED = {
  repo_id: WS,
  operation_id: 'op-1',
  attempt_id: 'op-1:1',
  started_at: 1700,
  pid: 42,
  confirmed: true
};

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-cancel-ws-'));
  process.env.XDG_STATE_HOME = tmp_state;
  handlers.__resetWorkerQueueForTest();
});

afterEach(() => {
  __resetWorkerAttachmentsForTest();
  handlers.__resetWorkerQueueForTest();
  delete process.env.XDG_STATE_HOME;
  removeTempDir(tmp_state);
});

test('keeps the latest condition schedule and retry-chain impact outside recent history', () => {
  const operation = {
    schema: 1,
    repo_id: WS,
    state: 'failed',
    kind: 'deploy',
    finished_at: Date.now(),
    attempt_id: 'tip:1',
    failure: { code: 'condition_wait' },
    subjects: [{ bead_id: 'UI-tip' }]
  };
  const queue = {
    repo_operations: {
      tip: { ...operation, retry_of: 'prior' },
      prior: {
        ...operation,
        subjects: [{ bead_id: 'UI-prior' }],
        superseded_by: 'tip',
        pr_verifications: { 'UI-shared': { pr_number: 5 } }
      }
    }
  };

  const snapshot = handlers.repoOperationSnapshot(queue, WS, {}, {});

  expect(snapshot.repo_operations).toMatchObject([
    {
      operation_id: 'tip',
      condition_wait: true,
      attempt_id: 'tip:1',
      affected_bead_ids: expect.arrayContaining([
        'UI-tip',
        'UI-prior',
        'UI-shared'
      ]),
      prs: [{ bead_id: 'UI-shared', pr_number: 5 }]
    }
  ]);
});

test.each(['missing', 'read_only', 'unknown_root', 'snapshot'])(
  'limits settings removal by repository and permission · %s',
  async (scenario) => {
    const sock = fakeSocket();
    setConnWorkspace(sock, { root_dir: WS, db_path: '' });
    const removal = {
      action: scenario === 'snapshot' ? 'snapshot' : 'recheck',
      repo_id: WS,
      operation_id: 'op-1',
      expected_revision: 1,
      state: 'queued',
      target_sha: null,
      hold_reason: null,
      execution_hold: null
    };

    await handlers.handleWorkerRepoOperationDismiss(sock, {
      id: 'read',
      type: 'worker-repo-operation-dismiss',
      payload: {
        root_dir: scenario === 'unknown_root' ? '/not-registered' : WS,
        read_only: scenario === 'read_only',
        removal
      }
    });
    const result = JSON.parse(sock.sent.at(-1));

    if (scenario === 'snapshot') {
      expect(result.payload).toMatchObject({
        ok: true,
        queue: expect.any(Object)
      });
    } else if (scenario === 'missing') {
      expect(result.payload).toMatchObject({
        ok: false,
        reason: 'no_attachment'
      });
    } else {
      expect(result.error.code).toBe(
        scenario === 'read_only' ? 'read_only' : 'bad_request'
      );
    }
  }
);

describe('worker-repo-operation-cancel-running (UI-v474)', () => {
  test('refuses a cancel without explicit confirmation before the coordinator', async () => {
    const cancel_running = attachCoordinator(async () => ({ ok: true }));

    const reply = await cancelClick({ ...CONFIRMED, confirmed: undefined });

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(cancel_running).not.toHaveBeenCalled();
  });

  test('refuses a cancel that does not name the running invocation', async () => {
    const cancel_running = attachCoordinator(async () => ({ ok: true }));

    const reply = await cancelClick({ ...CONFIRMED, started_at: undefined });

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(cancel_running).not.toHaveBeenCalled();
  });

  test('refuses a cancel that does not name the running process', async () => {
    const cancel_running = attachCoordinator(async () => ({ ok: true }));

    const reply = await cancelClick({ ...CONFIRMED, pid: undefined });

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(cancel_running).not.toHaveBeenCalled();
  });

  test('hands the confirmed invocation identity to the coordinator', async () => {
    const cancel_running = attachCoordinator(async () => ({
      ok: true,
      operation_id: 'op-1'
    }));

    const reply = await cancelClick(CONFIRMED);

    expect(cancel_running).toHaveBeenCalledWith(CONFIRMED);
    expect(reply.payload).toMatchObject({ ok: true });
    expect(reply.payload.queue).toBeTruthy();
  });

  test('relays the coordinator refusal reason with the current queue', async () => {
    attachCoordinator(async () => ({
      ok: false,
      code: 'repo_operation_cancel_stale'
    }));

    const reply = await cancelClick(CONFIRMED);

    expect(reply.payload).toMatchObject({
      ok: false,
      reason: 'repo_operation_cancel_stale'
    });
    expect(reply.payload.queue).toBeTruthy();
  });

  test('marks a repeated request as already requested', async () => {
    attachCoordinator(async () => ({
      ok: true,
      operation_id: 'op-1',
      already_requested: true
    }));

    const reply = await cancelClick(CONFIRMED);

    expect(reply.payload).toMatchObject({ ok: true, already_requested: true });
  });

  test('replies no_attachment when the workspace runs no coordinator', async () => {
    const reply = await cancelClick(CONFIRMED);

    expect(reply.payload).toMatchObject({ ok: false, reason: 'no_attachment' });
  });

  test('projects the running invocation and its pending cancel request on the card', () => {
    const queue = {
      revision: 1,
      queue: [],
      pr_wait: [],
      done: [],
      attempts: {},
      repo_operations: {
        'op-1': {
          schema: 1,
          kind: 'verify',
          state: 'running',
          attempt_id: 'op-1:1',
          process_identity: { pid: 42, pgid: 42, started_at: 1700 },
          cancel_request: { at: 1800, pid: 42, started_at: 1700 }
        }
      }
    };

    const card = /** @type {any} */ (handlers.decorateQueue(tmp_state, queue))
      .repo_operations[0];

    expect(card).toMatchObject({
      attempt_id: 'op-1:1',
      run_started_at: 1700,
      run_pid: 42,
      cancel_requested_at: 1800
    });
  });

  test('projects the cancellation reason on a cancelled card', () => {
    const queue = {
      revision: 1,
      queue: [],
      pr_wait: [],
      done: [],
      attempts: {},
      repo_operations: {
        'op-1': {
          schema: 1,
          kind: 'deploy',
          state: 'cancelled',
          cancellation_reason: 'user_request'
        }
      }
    };

    const card = /** @type {any} */ (handlers.decorateQueue(tmp_state, queue))
      .repo_operations[0];

    expect(card.cancellation_reason).toBe('user_request');
  });
});
