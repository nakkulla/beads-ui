import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  formatBoundaryLine,
  liveLogTimesPath
} from '../worker/repo-operation-log.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import {
  deployLogDir,
  repoOperationLogDir,
  verifyLogDir
} from '../worker/state-paths.js';
import { decorateQueue } from '../ws/worker-handlers.js';
import { createRepoOpsLogHandler } from './repo-ops-log.js';

/** @type {string} */
let tmp;
/** @type {string} */
let workspace;
/** @type {Record<string, any>} */
let queue;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-repo-ops-log-'));
  workspace = path.join(tmp, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  process.env.XDG_STATE_HOME = path.join(tmp, 'state');
  __resetWorkerRuntimeForTest();
  queue = {
    revision: 1,
    queue: [],
    pr_wait: [],
    done: [],
    attempts: {},
    repo_operations: {},
    cleanup_failed: {},
    completion_intents: {}
  };
});

afterEach(() => {
  __resetWorkerRuntimeForTest();
  delete process.env.XDG_STATE_HOME;
  removeTempDir(tmp);
});

/**
 * Write one log file and return its path.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string|Buffer} content
 */
function writeLog(dir, name, content) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

/**
 * @param {Record<string, string>} query
 * @param {{ workspaces?: string[], handler?: ReturnType<typeof createRepoOpsLogHandler> }} [options]
 * @returns {{ status: number, body: any, cache_control: string|null }}
 */
function request(query, options = {}) {
  const handler =
    options.handler ||
    createRepoOpsLogHandler({
      workspaces: () => options.workspaces || [workspace],
      snapshot: () => queue
    });
  let status = 200;
  /** @type {any} */
  let body = null;
  /** @type {Map<string, string>} */
  const headers = new Map();
  const response = {
    /** @param {number} value */
    status(value) {
      status = value;
      return response;
    },
    /**
     * @param {string} name
     * @param {string} value
     */
    set(name, value) {
      headers.set(name.toLowerCase(), value);
      return response;
    },
    /** @param {any} value */
    json(value) {
      body = value;
      return response;
    }
  };
  handler(/** @type {any} */ ({ query }), /** @type {any} */ (response));
  return { status, body, cache_control: headers.get('cache-control') ?? null };
}

/**
 * @param {Record<string, unknown>} payload
 */
function boundary(payload) {
  return formatBoundaryLine(payload, false);
}

/** @param {string} output */
function liveOperation(output = '') {
  const start = boundary({ event: 'start', attempt_id: 'same', at: 1000 });
  const log_path = writeLog(
    repoOperationLogDir(workspace),
    'live.log',
    start + output
  );
  queue.repo_operations.live = {
    attempt_id: 'same',
    log_path,
    state: 'running',
    kind: 'deploy',
    repo_id: 'here',
    started_at: 1010
  };
  const handler = createRepoOpsLogHandler({
    workspaces: () => [workspace],
    snapshot: () => queue
  });
  return {
    log_path,
    start,
    read: () =>
      request(
        { workspace, id: 'live', source: 'operation', view: 'summary' },
        { handler }
      )
  };
}

describe('GET /api/repo-ops-log card summary', () => {
  test('returns output from the current attempt without borrowing its boundary clock', () => {
    const live = liveOperation('결과 하나\n');

    const result = live.read();

    expect(result).toMatchObject({
      status: 200,
      body: {
        attempt: { started_at: 1000 },
        line: '결과 하나',
        output_at: null
      }
    });
  });

  test('updates the recorded time when identical output is appended', () => {
    const live = liveOperation('same\n');
    const end = Buffer.byteLength(live.start + 'same\n');
    const time_file = liveLogTimesPath(live.log_path);
    const times = {
      pid: 100,
      started_at: 1000,
      start_offset: 0,
      body_offset: Buffer.byteLength(live.start)
    };
    fs.writeFileSync(
      time_file,
      JSON.stringify({
        ...times,
        output: { deploy: { offset: end, at: 5000 } }
      })
    );

    const first = live.read().body;
    fs.appendFileSync(live.log_path, 'same\n');
    fs.writeFileSync(
      time_file,
      JSON.stringify({
        ...times,
        output: { deploy: { offset: end + 5, at: 8000 } }
      })
    );
    const second = live.read().body;

    expect(
      [first, second].map(({ line, output_at }) => [line, output_at])
    ).toEqual([
      ['same', 5000],
      ['same', 8000]
    ]);
  });

  test('resets display state for a retry using the same attempt id', () => {
    const live = liveOperation('repo-ops deploy: step 1/5: 설치\nold output\n');
    const first = live.read().body;
    fs.appendFileSync(
      live.log_path,
      boundary({ event: 'end', attempt_id: 'same', at: 1600 }) +
        boundary({ event: 'start', attempt_id: 'same', at: 2000 })
    );
    queue.repo_operations.live.retry = { consumed_key: ['a', 'b', 'c'] };

    const second = live.read().body;

    expect(first).toMatchObject({ line: 'old output', step: { index: 1 } });
    expect(second).toMatchObject({
      attempt: { started_at: 2000 },
      line: null,
      output_at: null,
      step: null
    });
  });

  test('keeps a retry running while only the earlier end boundary exists', () => {
    const live = liveOperation(
      'old output\n' + boundary({ event: 'end', attempt_id: 'same', at: 1600 })
    );

    const result = live.read().body;

    expect(result).toMatchObject({
      status: 'running',
      attempt: null,
      line: null
    });
  });

  test('picks up a retry whose start boundary arrives after the first poll', () => {
    const live = liveOperation(
      'old output\n' + boundary({ event: 'end', attempt_id: 'same', at: 1600 })
    );
    live.read();

    fs.appendFileSync(
      live.log_path,
      boundary({ event: 'start', attempt_id: 'same', at: 2000 }) +
        'new output\n'
    );
    const result = live.read().body;

    expect(result).toMatchObject({
      status: 'running',
      attempt: { started_at: 2000 },
      line: 'new output'
    });
  });

  test('picks up a start boundary written after a poll of the empty log', () => {
    const live = liveOperation();
    fs.writeFileSync(live.log_path, '');
    live.read();

    fs.appendFileSync(live.log_path, live.start + 'first output\n');
    const result = live.read().body;

    expect(result).toMatchObject({
      status: 'running',
      attempt: { started_at: 1000 },
      line: 'first output'
    });
  });

  test('redacts a credential completed across two reads', () => {
    const live = liveOperation('normal\nBearer ');
    const first = live.read().body;

    fs.appendFileSync(live.log_path, 'sensitive-value-12345\n');
    const second = live.read().body;

    expect([first.line, second.line]).toEqual(['normal', '[redacted]']);
  });

  test('suppresses text inside a multiline private key across polls', () => {
    const live = liveOperation('safe\n-----BEGIN PRIVATE KEY-----\n');
    live.read();

    fs.appendFileSync(live.log_path, 'privateKeyBody\n');
    const result = live.read();

    expect(result.body.line).toBe('safe');
  });

  test('reads only appended bytes and retains the step above long output', () => {
    const live = liveOperation(
      'repo-ops deploy: step 2/5: 번들 생성\n' + 'test output\n'.repeat(100_000)
    );
    live.read();
    const read_sync = vi.spyOn(fs, 'readSync');

    fs.appendFileSync(live.log_path, 'newest\n');
    const result = live.read();

    expect(read_sync.mock.calls.map(([, buffer]) => buffer.byteLength)).toEqual(
      [7]
    );
    expect(result.body).toMatchObject({
      line: 'newest',
      step: { name: '번들 생성', index: 2, total: 5 }
    });
  });

  test.each([
    'repo-ops verify: step 3/5: 다른 종류',
    'repo-ops deploy: step 4/3: 범위 초과',
    'repo-ops deploy: step 0/5: 시작 번호 오류',
    'repo-ops deploy: step 5/100: 전체 수도 범위 초과',
    ' repo-ops deploy: step 4/5: 앞에 공백'
  ])('treats %s as ordinary output', (line) => {
    const live = liveOperation(`${line}\n`);

    const result = live.read();

    expect(result.body).toMatchObject({ line: line.trim(), step: null });
  });

  test('redacts and clips a long stage name', () => {
    const live = liveOperation(
      `repo-ops deploy: step 3/5: token=example123 ${'글'.repeat(50)}\n`
    );

    const result = live.read();

    expect(result.body.step.name).toBe(`[redacted] ${'글'.repeat(28)}…`);
  });

  test('withholds a log outside the workspace log roots in summary mode', () => {
    const log_path = writeLog(tmp, 'elsewhere.log', 'outside');
    queue.repo_operations.live = { log_path, state: 'running', kind: 'deploy' };

    const result = request({
      workspace,
      id: 'live',
      source: 'operation',
      view: 'summary'
    });

    expect(result).toMatchObject({
      status: 403,
      body: { ok: false, error: 'forbidden' }
    });
  });

  test.each([
    [[], null],
    [[240_000], 240_000],
    [[40, 9, 20, 10], 15],
    [[500, 50, 30, 20, 10, 5], 20]
  ])(
    'takes the median of the latest valid successful runs (%j)',
    (durations, median) => {
      const live = liveOperation();
      /** @type {Record<string, any>} */
      const ordinary = { repo_id: 'here', kind: 'deploy', state: 'succeeded' };
      durations.forEach((duration, index) => {
        const finished_at = 500_000 + index * 1000;
        queue.repo_operations[`success-${index}`] = {
          ...ordinary,
          started_at: finished_at - duration,
          finished_at
        };
      });
      Object.assign(queue.repo_operations, {
        failed: {
          ...ordinary,
          state: 'failed',
          started_at: 1,
          finished_at: 999_999
        },
        missing: { ...ordinary, started_at: null, finished_at: 999_999 },
        reversed: { ...ordinary, started_at: 999_999, finished_at: 999_999 },
        foreign: {
          ...ordinary,
          repo_id: 'elsewhere',
          started_at: 1,
          finished_at: 999_999
        },
        verify: {
          ...ordinary,
          kind: 'verify',
          started_at: 1,
          finished_at: 999_999
        }
      });

      const result = live.read();

      expect(result.body.typical_ms).toBe(median);
    }
  );
});

/**
 * A needs_human completion intent for root `R-1`.
 *
 * @param {Record<string, unknown>} [extra]
 */
function needsHumanIntent(extra = {}) {
  return {
    target_base: 'main',
    phase: 'needs_human',
    subject: { role: 'root', bead_id: 'R-1' },
    active_op: null,
    terminal_reason: null,
    auto_resolution: null,
    paused_resolution: null,
    ...extra
  };
}

describe('GET /api/repo-ops-log request checks', () => {
  test('rejects a workspace outside the registry', () => {
    const result = request(
      { workspace: path.join(tmp, 'other'), source: 'operation', id: 'op-1' },
      { workspaces: [workspace] }
    );

    expect(result).toMatchObject({
      status: 403,
      body: { ok: false, error: 'forbidden' },
      cache_control: 'no-store'
    });
  });

  test('rejects an unknown source', () => {
    const result = request({ workspace, source: 'file', id: 'op-1' });

    expect(result).toMatchObject({
      status: 400,
      body: { ok: false, error: 'bad_request' }
    });
  });

  test('answers not_found for a record the queue does not hold', () => {
    const result = request({ workspace, source: 'operation', id: 'op-404' });

    expect(result).toMatchObject({
      status: 404,
      body: { ok: false, error: 'not_found' }
    });
  });

  test('answers not_found for an inherited property name', () => {
    const result = request({ workspace, source: 'operation', id: '__proto__' });

    expect(result.body).toEqual({ ok: false, error: 'not_found' });
  });

  test('answers not_found when the stored log file is gone', () => {
    queue.repo_operations['op-1'] = {
      state: 'failed',
      log_path: path.join(repoOperationLogDir(workspace), 'op-1.log')
    };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body).toEqual({ ok: false, error: 'not_found' });
  });

  test('refuses a stored path outside the workspace log directories', () => {
    const outside = writeLog(path.join(tmp, 'elsewhere'), 'secret.log', 'x\n');
    queue.repo_operations['op-1'] = { state: 'failed', log_path: outside };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result).toMatchObject({
      status: 403,
      body: { ok: false, error: 'forbidden' }
    });
  });

  test('refuses a symlink in the log directory that points outside it', () => {
    const outside = writeLog(path.join(tmp, 'elsewhere'), 'secret.log', 'x\n');
    const dir = repoOperationLogDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    const link = path.join(dir, 'op-1.log');
    fs.symlinkSync(outside, link);
    queue.repo_operations['op-1'] = { state: 'failed', log_path: link };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body).toEqual({ ok: false, error: 'forbidden' });
  });
});

describe('GET /api/repo-ops-log sources', () => {
  test('reads an operation log split into attempts with its failure summary', () => {
    const log_path = writeLog(
      repoOperationLogDir(workspace),
      'op-1.log',
      `${boundary({ event: 'start', attempt_id: 'op-1:1', at: 10 })}npm ERR! boom\n${boundary({ event: 'end', attempt_id: 'op-1:1', at: 20, exit_code: 1, signal: null, timed_out: false })}`
    );
    queue.repo_operations['op-1'] = {
      state: 'failed',
      log_path,
      failure: { code: 'script_failed', summary: 'npm ERR! boom' }
    };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body).toEqual({
      ok: true,
      path: log_path,
      total_bytes: fs.statSync(log_path).size,
      truncated_bytes: 0,
      running: false,
      summary: 'npm ERR! boom',
      summary_prefix: false,
      preamble: [],
      attempts: [
        {
          attempt_id: 'op-1:1',
          started_at: 10,
          finished_at: 20,
          exit_code: 1,
          signal: null,
          timed_out: false,
          lines: ['npm ERR! boom']
        }
      ]
    });
  });

  test('returns a colored failure summary in the same ANSI-free form as its line', () => {
    const colored = '\u001b[31mnpm ERR! boom\u001b[0m';
    const log_path = writeLog(
      repoOperationLogDir(workspace),
      'op-1.log',
      `${boundary({ event: 'start', attempt_id: 'op-1:1', at: 10 })}${colored}\n${boundary({ event: 'end', attempt_id: 'op-1:1', at: 20, exit_code: 1, signal: null, timed_out: false })}`
    );
    queue.repo_operations['op-1'] = {
      state: 'failed',
      log_path,
      failure: { code: 'script_failed', summary: colored }
    };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body.summary).toBe('npm ERR! boom');
    expect(result.body.attempts[0].lines).toEqual([result.body.summary]);
  });

  test('flags a summary cut at the settlement limit and drops its torn escape', () => {
    const line = `\u001b[1mError: ${'z'.repeat(400)}\u001b[0m`;
    const cut = line.slice(0, 200);
    const torn = `${cut.slice(0, 197)}\u001b[3`;
    const log_path = writeLog(
      repoOperationLogDir(workspace),
      'op-1.log',
      `${line}\n`
    );
    queue.repo_operations['op-1'] = {
      state: 'failed',
      log_path,
      failure: { code: 'script_failed', summary: torn }
    };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body.summary_prefix).toBe(true);
    expect(result.body.summary).toBe(cut.slice(4, 197));
    expect(result.body.preamble[0].startsWith(result.body.summary)).toBe(true);
  });

  test('reads a cleanup failure log as a preamble-only log', () => {
    const log_path = writeLog(
      verifyLogDir(workspace),
      'cleanup.log',
      'git push failed\n'
    );
    queue.cleanup_failed['UI-1'] = {
      step: 'branch_cleanup',
      reason: 'push_failed',
      log_path
    };

    const result = request({ workspace, source: 'cleanup', id: 'UI-1' });

    expect(result.body).toMatchObject({
      ok: true,
      running: false,
      preamble: ['git push failed'],
      attempts: []
    });
  });

  test('redacts credential-shaped text in the returned lines', () => {
    const log_path = writeLog(
      deployLogDir(workspace),
      'deploy.log',
      'token=abcdef123\n'
    );
    queue.cleanup_failed['UI-1'] = { log_path };

    const result = request({ workspace, source: 'cleanup', id: 'UI-1' });

    expect(result.body.preamble).toEqual(['[redacted]']);
  });

  test('reads the completion log the terminal reason names, the path the projection shows', () => {
    const log_path = writeLog(
      deployLogDir(workspace),
      'terminal.log',
      'deploy failed\n'
    );
    queue.completion_intents['R-1'] = needsHumanIntent({
      terminal_reason: { stage: 'deploy', reason: 'x', log_path }
    });

    const result = request({ workspace, source: 'completion', id: 'R-1' });

    expect(result.body.path).toBe(log_path);
    expect(
      /** @type {any} */ (decorateQueue(workspace, queue)).completion_status[
        'R-1'
      ].log_path
    ).toBe(result.body.path);
  });

  test('reads the completion log of the stopped cleanup, the path the projection shows', () => {
    const log_path = writeLog(
      verifyLogDir(workspace),
      'cleanup.log',
      'cleanup failed\n'
    );
    queue.completion_intents['R-1'] = needsHumanIntent();
    queue.cleanup_failed['R-1'] = { step: 'branch_cleanup', log_path };

    const result = request({ workspace, source: 'completion', id: 'R-1' });

    expect(result.body.path).toBe(log_path);
    expect(
      /** @type {any} */ (decorateQueue(workspace, queue)).completion_status[
        'R-1'
      ].log_path
    ).toBe(result.body.path);
  });

  test('reads the completion log of the verify observation, the path the projection shows', () => {
    const log_path = writeLog(
      verifyLogDir(workspace),
      'verify.log',
      'verify failed\n'
    );
    queue.completion_intents['R-1'] = needsHumanIntent();
    getWorkerRuntime().prObservations.recordVerify(
      workspace,
      'R-1',
      /** @type {any} */ ({ sha: 'a'.repeat(40), status: 'failed', log_path })
    );

    const result = request({ workspace, source: 'completion', id: 'R-1' });

    expect(result.body.path).toBe(log_path);
    expect(
      /** @type {any} */ (decorateQueue(workspace, queue)).completion_status[
        'R-1'
      ].log_path
    ).toBe(result.body.path);
  });
});

describe('GET /api/repo-ops-log running flag', () => {
  test.each([
    ['queued', true],
    ['running', true],
    ['retry_pending', true],
    ['succeeded', false],
    ['failed', false]
  ])('reports an operation in %s as running=%s', (state, expected) => {
    const log_path = writeLog(repoOperationLogDir(workspace), 'op-1.log', '');
    queue.repo_operations['op-1'] = { state, log_path };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body.running).toBe(expected);
  });

  test('reports the queued stretch between a failure and its retry as running', () => {
    const log_path = writeLog(
      repoOperationLogDir(workspace),
      'op-1.log',
      `${boundary({ event: 'start', attempt_id: 'op-1:1', at: 1 })}fail\n${boundary({ event: 'end', attempt_id: 'op-1:1', at: 2, exit_code: 1, signal: null, timed_out: false })}`
    );
    queue.repo_operations['op-1'] = {
      state: 'queued',
      log_path,
      retry: { outcome: 'pending', consumed_key: ['a', 'b', 'c'] }
    };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body).toMatchObject({
      running: true,
      attempts: [{ exit_code: 1 }]
    });
  });

  test('reports a completion in a non-terminal phase as running', () => {
    const log_path = writeLog(verifyLogDir(workspace), 'verify.log', 'x\n');
    queue.completion_intents['R-1'] = needsHumanIntent({
      phase: 'retrying',
      terminal_reason: { log_path }
    });

    const result = request({ workspace, source: 'completion', id: 'R-1' });

    expect(result.body.running).toBe(true);
  });

  test('reports a needs_human completion as not running', () => {
    const log_path = writeLog(verifyLogDir(workspace), 'verify.log', 'x\n');
    queue.completion_intents['R-1'] = needsHumanIntent({
      terminal_reason: { log_path }
    });

    const result = request({ workspace, source: 'completion', id: 'R-1' });

    expect(result.body.running).toBe(false);
  });
});

describe('GET /api/repo-ops-log tail window', () => {
  const KIB = 1024;

  test('keeps the cut-off start metadata of a running log', () => {
    const body = `${'r'.repeat(99)}\n`.repeat(6 * KIB);
    const log_path = writeLog(
      repoOperationLogDir(workspace),
      'op-1.log',
      `${boundary({ event: 'start', attempt_id: 'op-1:1', at: 1234 })}${body}latest\n`
    );
    queue.repo_operations['op-1'] = { state: 'running', log_path };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body.truncated_bytes).toBeGreaterThan(0);
    expect(result.body.attempts).toHaveLength(1);
    expect(result.body.attempts[0]).toMatchObject({
      started_at: 1234,
      finished_at: null
    });
    expect(result.body.attempts[0].lines.at(-1)).toBe('latest');
    expect(result.body.attempts[0].lines[0]).toBe('r'.repeat(99));
  });

  test('keeps the metadata of a finished attempt whose body is entirely cut', () => {
    const body = `${'f'.repeat(99)}\n`.repeat(6 * KIB);
    const log_path = writeLog(
      repoOperationLogDir(workspace),
      'op-1.log',
      `${boundary({ event: 'start', attempt_id: 'op-1:1', at: 1 })}${body}${boundary({ event: 'end', attempt_id: 'op-1:1', at: 2, exit_code: 1, signal: null, timed_out: false })}${boundary({ event: 'start', attempt_id: 'op-1:1', at: 3 })}${body}${boundary({ event: 'end', attempt_id: 'op-1:1', at: 4, exit_code: 1, signal: null, timed_out: false })}`
    );
    queue.repo_operations['op-1'] = { state: 'failed', log_path };

    const result = request({ workspace, source: 'operation', id: 'op-1' });

    expect(result.body.attempts).toHaveLength(2);
    expect(result.body.attempts[0]).toMatchObject({
      started_at: 1,
      finished_at: 2,
      exit_code: 1,
      lines: [],
      body_truncated: true
    });
    expect(result.body.attempts[1]).toMatchObject({
      started_at: 3,
      finished_at: 4
    });
  });
});
