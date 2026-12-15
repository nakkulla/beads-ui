import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { prWaitProgress } from '../../app/views/worker/pr-wait-progress.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { formatBoundaryLine } from '../worker/repo-operation-log.js';
import {
  decorateQueue,
  handleWorkerRepoOperationConfirmDeployment
} from './worker-handlers.js';

/** The projection's tail window, `OPERATION_TAIL_BYTES` in worker-handlers. */
const TAIL_BYTES = 2000;

/** @type {string} */
let tmp;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-output-tail-'));
});

afterEach(() => {
  removeTempDir(tmp);
});

/**
 * The `출력` tail the operation card carries for a failed operation whose log
 * holds `content`.
 *
 * @param {string} content
 * @returns {string}
 */
function outputTailOf(content) {
  const log_path = path.join(tmp, 'op-1.log');
  fs.writeFileSync(log_path, content);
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
        state: 'failed',
        log_path,
        failure: { code: 'script_failed', detail: '', interrupted: false }
      }
    }
  };
  const decorated = /** @type {any} */ (decorateQueue(tmp, queue));
  return decorated.repo_operations[0].output_tail;
}

describe('operation card output tail (UI-i8cy §5.2)', () => {
  test('projects a redacted reason only for a deployment condition wait', () => {
    const failure = {
      code: 'condition_wait',
      detail: '',
      summary: 'busy token=example'
    };
    const op = {
      schema: 1,
      kind: 'deploy',
      state: 'failed',
      source: 'manual',
      failure
    };

    const result = decorateQueue(tmp, {
      revision: 1,
      queue: [],
      pr_wait: [],
      done: [],
      attempts: {},
      repo_operations: {
        wait: op,
        other: { ...op, failure: { ...failure, code: 'script_failed' } },
        verify: { ...op, kind: 'verify' }
      }
    });

    expect(result.repo_operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation_id: 'wait',
          failure: expect.objectContaining({ summary: 'busy [redacted]' })
        })
      ])
    );
    for (const card of /** @type {any[]} */ (result.repo_operations)) {
      if (card.operation_id !== 'wait') {
        expect(card.failure).not.toHaveProperty('summary');
      }
      expect(card).not.toHaveProperty('next_retry_at');
    }
    expect(JSON.stringify(result.repo_operations)).not.toContain('example');
  });

  test('separates an idle inquiry from the held PR deployment status', () => {
    const merge_sha = 'a'.repeat(40);
    const bead_id = 'UI-1';
    const queue = decorateQueue(tmp, {
      revision: 1,
      queue: [],
      pr_wait: [],
      done: [],
      attempts: {},
      interactive_sessions: {
        'repo-op:op:resolve': {
          bead_id: 'repo-op:op',
          kind: 'resolve',
          state: 'live',
          turn_state: 'idle',
          settled_at: null,
          conversation: { early_diagnosis: true }
        }
      },
      repo_operations: {
        op: {
          schema: 1,
          kind: 'deploy',
          state: 'running',
          repo_id: tmp,
          target_sha: merge_sha,
          subjects: [{ bead_id, merged_sha: merge_sha }],
          execution_hold: 'deployment_unconfirmed',
          hold_reason: 'timeout:aligned'
        }
      }
    });

    const progress = prWaitProgress({
      bead_id,
      merge_sha,
      cleanup_cursor: 'repo_operations',
      repo_operations: queue.repo_operations
    });

    expect(progress?.label).toBe('배포 시간 초과 · 서비스 확인 필요');
    expect(
      progress?.held_deploy?.resolve.interactive_sessions[0].turn_state
    ).toBe('idle');
    expect(progress?.operation).toBeUndefined();
  });

  test('projects the exact deployment attempt for a human check', () => {
    const operation = {
      kind: 'deploy',
      state: 'running',
      timeout_mode: 'progress',
      attempt_id: 'try-1',
      target_sha: 'c'.repeat(40),
      repo_id: tmp,
      execution_hold: 'deployment_unconfirmed'
    };

    const result = /** @type {any} */ (
      decorateQueue(tmp, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {},
        repo_operations: { op: { schema: 1, ...operation } }
      })
    );

    expect(result.repo_operations[0]).toMatchObject(operation);
  });

  test('rejects a deployment check without explicit confirmation at the transport boundary', async () => {
    const replies = /** @type {any[]} */ ([]);
    const ws = /** @type {never} */ ({
      send: (/** @type {string} */ raw) => replies.push(JSON.parse(raw))
    });

    await handleWorkerRepoOperationConfirmDeployment(ws, {
      id: 'one',
      type: 'worker-repo-operation-confirm-deployment',
      payload: {
        repo_id: tmp,
        operation_id: 'op',
        attempt_id: 'try-1',
        target_sha: 'c'.repeat(40)
      }
    });

    expect(replies).toMatchObject([
      { ok: false, error: { code: 'bad_request' } }
    ]);
  });

  test('projects the invocation budget and unresolved cleanup on its own card', () => {
    const operation = {
      kind: 'verify',
      state: 'failed',
      timeout_mode: 'progress',
      timeout_ms: 2500,
      execution_hold: 'cleanup_unconfirmed'
    };

    const result = /** @type {any} */ (
      decorateQueue(tmp, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {},
        repo_operations: { op: { schema: 1, ...operation } }
      })
    );

    expect(result.repo_operations[0]).toMatchObject(operation);
  });

  test('drops a boundary line the tail window cut in half', () => {
    const end_line = formatBoundaryLine(
      {
        event: 'end',
        attempt_id: 'op-1:1',
        at: 1791268150000,
        exit_code: 1,
        signal: null,
        timed_out: false
      },
      false
    );
    const head = 'early output\n'.repeat(20);
    // 198 ten-byte lines: the window starts 20 bytes before the end line
    // finishes, inside its JSON.
    const tail = 'tail line\n'.repeat((TAIL_BYTES - 20) / 10);
    const content = `${head}${end_line}${tail}`;

    const output = outputTailOf(content);

    expect(output).toBe(tail);
  });

  test('keeps the tail of one long line the window cut without a newline', () => {
    const long_line = `${'a'.repeat(1000)}${'b'.repeat(3000)}`;

    const output = outputTailOf(long_line);

    expect(output).toBe('b'.repeat(TAIL_BYTES));
  });

  test('drops the whole boundary line inside the tail window', () => {
    const content = `${formatBoundaryLine({ event: 'start', attempt_id: 'op-1:1', at: 1 }, false)}npm ERR! boom\n`;

    const output = outputTailOf(content);

    expect(output).toBe('npm ERR! boom\n');
  });
});
