import { spawn as spawnMock } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../test/remove-temp-dir.js';
import {
  bdCommandStats,
  bdMutationEpoch,
  entryFor,
  getBdBin,
  getGitUserName,
  kvGetJson,
  kvListJson,
  kvSetJson,
  runBd,
  runBdJson,
  runShell,
  stderrTail
} from './bd.js';

// Mock child_process.spawn before importing the module under test
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

/**
 * @param {string} stdoutText
 * @param {string} stderrText
 * @param {number} code
 */
function makeFakeProc(stdoutText, stderrText, code) {
  const cp = /** @type {any} */ (new EventEmitter());
  const out = new PassThrough();
  const err = new PassThrough();
  cp.stdout = out;
  cp.stderr = err;
  // Simulate async emission
  setTimeout(() => {
    if (stdoutText) {
      out.write(stdoutText);
    }
    out.end();
    if (stderrText) {
      err.write(stderrText);
    }
    err.end();
    cp.emit('close', code);
  }, 0);
  return cp;
}

const mockedSpawn = /** @type {import('vitest').Mock} */ (spawnMock);
/** @type {string[]} */
const temp_dirs = [];

function make_temp_dir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-bd-'));
  temp_dirs.push(dir);
  return dir;
}

beforeEach(() => {
  mockedSpawn.mockReset();
});

afterEach(() => {
  for (const dir of temp_dirs.splice(0)) {
    try {
      removeTempDir(dir);
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('getBdBin', () => {
  test('returns env BD_BIN when set', () => {
    const prev = process.env.BD_BIN;
    process.env.BD_BIN = '/custom/bd';
    expect(getBdBin()).toBe('/custom/bd');
    if (prev) {
      process.env.BD_BIN = prev;
    } else {
      delete process.env.BD_BIN;
    }
  });
});

describe('runBd', () => {
  test('prepends --sandbox by default', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));
    await runBd(['list', '--json']);

    const args = mockedSpawn.mock.calls[0][1];
    expect(args[0]).toBe('--sandbox');
    expect(args.slice(1)).toEqual(['list', '--json']);
  });

  test('does not duplicate --sandbox when caller already provides it', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));
    await runBd(['--sandbox', 'list', '--json']);

    const args = mockedSpawn.mock.calls[0][1];
    expect(args).toEqual(['--sandbox', 'list', '--json']);
  });

  test('allows disabling default sandbox via BDUI_BD_SANDBOX', async () => {
    const prev = process.env.BDUI_BD_SANDBOX;
    process.env.BDUI_BD_SANDBOX = '0';
    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));

    await runBd(['list', '--json']);

    const args = mockedSpawn.mock.calls[0][1];
    expect(args).toEqual(['list', '--json']);

    if (prev === undefined) {
      delete process.env.BDUI_BD_SANDBOX;
    } else {
      process.env.BDUI_BD_SANDBOX = prev;
    }
  });

  test('allows disabling sandbox per call', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));

    await runBd(['dolt', 'pull'], { sandbox: false });

    const args = mockedSpawn.mock.calls[0][1];
    expect(args).toEqual(['dolt', 'pull']);
  });

  test('returns stdout/stderr and exit code', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));
    const res = await runBd(['--version']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('ok');
  });

  test('non-zero exit propagates code and stderr', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'boom', 1));
    const res = await runBd(['list']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('boom');
  });

  test('keeps an exited child successful after the event loop stalls past its timeout', async () => {
    const { spawn } = /** @type {typeof import('node:child_process')} */ (
      await vi.importActual('node:child_process')
    );
    mockedSpawn.mockImplementationOnce((_bin, _args, options) => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          'process.stdout.write("ready"); setTimeout(() => process.exit(0), 20)'
        ],
        options
      );
      child.stdout.once('data', () => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
      });
      return child;
    });

    const result = await runBd(['version'], { timeout_ms: 2000 });

    expect(result).toMatchObject({
      code: 0,
      timed_out: false,
      stdout: 'ready'
    });
  });

  test('kills a child still running past its timeout with exit code 124', async () => {
    const { spawn } = /** @type {typeof import('node:child_process')} */ (
      await vi.importActual('node:child_process')
    );
    const kill = vi.fn();
    mockedSpawn.mockImplementationOnce((_bin, _args, options) => {
      const child = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        options
      );
      kill.mockImplementation(child.kill.bind(child));
      child.kill = kill;
      return child;
    });

    const result = await runBd(['version'], { timeout_ms: 100 });

    expect(result).toMatchObject({ code: 124, timed_out: true });
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  test('sets BEADS_DB for workspace-local SQLite db', async () => {
    const root = make_temp_dir();
    const beads_dir = path.join(root, '.beads');
    fs.mkdirSync(beads_dir, { recursive: true });
    const workspace_db = path.join(beads_dir, 'ui.db');
    fs.writeFileSync(workspace_db, '');

    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));
    await runBd(['list'], { cwd: root, env: {} });

    const options = mockedSpawn.mock.calls[0][2];
    expect(options.env.BEADS_DB).toBe(workspace_db);
  });

  test('does not force BEADS_DB when workspace has no local SQLite db', async () => {
    const root = make_temp_dir();

    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));
    await runBd(['list'], { cwd: root, env: {} });

    const options = mockedSpawn.mock.calls[0][2];
    expect(options.env.BEADS_DB).toBeUndefined();
  });

  test('preserves explicit BEADS_DB from caller env', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));
    await runBd(['list'], { env: { BEADS_DB: '/custom/workspace.db' } });

    const options = mockedSpawn.mock.calls[0][2];
    expect(options.env.BEADS_DB).toBe('/custom/workspace.db');
  });
});

describe('bdMutationEpoch', () => {
  test.each([
    [['kv', 'get', 'some_key', '--json']],
    [['kv', 'list', '--json']],
    [['dep', 'list', 'UI-1', '--json']],
    [['count', '--json']],
    [['version', '--json']]
  ])('stays put after the read %j', async (args) => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('{}', '', 0));
    const before = bdMutationEpoch();

    await runBd(args);

    expect(bdMutationEpoch()).toBe(before);
  });

  test.each([
    [['kv', 'set', 'some_key', '{}']],
    [['dep', 'add', 'UI-1', 'UI-2']],
    [['update', 'UI-1', '--status', 'open']],
    [['frobnicate']]
  ])('advances after the write or unknown command %j', async (args) => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', '', 0));
    const before = bdMutationEpoch();

    await runBd(args);

    expect(bdMutationEpoch()).toBeGreaterThan(before);
  });
});

describe('bdCommandStats', () => {
  /**
   * @param {string} family
   * @param {string} workspace
   */
  function rowFor(family, workspace) {
    return bdCommandStats().commands.find(
      (row) => row.family === family && row.workspace === workspace
    );
  }

  test('counts a run under its command family and workspace', async () => {
    const cwd = make_temp_dir();
    mockedSpawn.mockReturnValueOnce(makeFakeProc('[]', '', 0));

    await runBd(['list', '--json'], { cwd });

    expect(rowFor('list', path.resolve(cwd))).toMatchObject({
      runs: 1,
      failures: 0
    });
  });

  test('counts a non-zero exit as a failure', async () => {
    const cwd = make_temp_dir();
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'boom', 3));

    await runBd(['show', 'UI-1', '--json'], { cwd });

    expect(rowFor('show', path.resolve(cwd))).toMatchObject({
      runs: 1,
      failures: 1
    });
  });

  test('keeps arguments after the command family out of the report', async () => {
    const cwd = make_temp_dir();
    mockedSpawn.mockReturnValueOnce(makeFakeProc('{}', '', 0));

    await runBd(['show', 'UI-secret-id', '--json'], { cwd });

    expect(JSON.stringify(bdCommandStats())).not.toContain('UI-secret-id');
  });

  /**
   * @param {string} prefix
   */
  function callersFrom(prefix) {
    return bdCommandStats().callers.filter((row) =>
      row.caller.startsWith(prefix)
    );
  }

  test('counts show runs from different call sites under different callers', async () => {
    const cwd = make_temp_dir();
    mockedSpawn.mockImplementation(() => makeFakeProc('{}', '', 0));
    const before = callersFrom('server/bd.test.js:').length;

    await runBd(['show', 'UI-1', '--json'], { cwd });
    await runBd(['show', 'UI-2', '--json'], { cwd });

    expect(callersFrom('server/bd.test.js:').length).toBe(before + 2);
  });

  test('leaves other command families out of the callers', async () => {
    const cwd = make_temp_dir();
    mockedSpawn.mockImplementation(() => makeFakeProc('[]', '', 0));
    const before = bdCommandStats().callers.reduce(
      (sum, row) => sum + row.runs,
      0
    );

    await runBd(['list', '--json'], { cwd });

    expect(
      bdCommandStats().callers.reduce((sum, row) => sum + row.runs, 0)
    ).toBe(before);
  });

  test('folds call sites past the limit into one overflow caller', async () => {
    const cwd = make_temp_dir();
    const sites_dir = fs.mkdtempSync(
      path.join(import.meta.dirname, '.tmp-show-callers-')
    );
    const sites_file = path.join(sites_dir, 'sites.mjs');
    const lines = Array.from({ length: 140 }, () => '  (run) => run(),');
    fs.writeFileSync(
      sites_file,
      `export const sites = [\n${lines.join('\n')}\n];\n`
    );
    mockedSpawn.mockImplementation(() => makeFakeProc('{}', '', 0));

    try {
      const { sites } = await import(pathToFileURL(sites_file).href);
      for (const site of sites) {
        await site(() => runBd(['show', 'UI-1', '--json'], { cwd }));
      }
    } finally {
      fs.rmSync(sites_dir, { recursive: true, force: true });
    }

    expect(bdCommandStats().callers.length).toBeLessThanOrEqual(129);
    expect(
      bdCommandStats().callers.find((row) => row.caller === '(other)')?.runs
    ).toBeGreaterThan(0);
  });
});

describe('runBdJson', () => {
  test('rejects a signalled probe even when the child already printed valid JSON', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough()
    });
    mockedSpawn.mockReturnValueOnce(child);
    setImmediate(() => {
      child.stdout.end('{"version":"1.2.0","schema_version":2}');
      child.emit('close', null, 'SIGTERM');
    });

    const result = await runBdJson(['version', '--json'], { timeout_ms: 2000 });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'bd_exit_error' }
    });
  });

  test('parses valid JSON output', async () => {
    const json = JSON.stringify([{ id: 'UI-1' }]);
    mockedSpawn.mockReturnValueOnce(makeFakeProc(json, '', 0));

    const res = await runBdJson(['list', '--json']);

    expect(res).toEqual({
      ok: true,
      data: [{ id: 'UI-1' }],
      protocol: { format: 'bare', schema_version: null }
    });
  });

  test('unwraps schema v2 envelope output', async () => {
    const issue_rows = [{ id: 'UI-1' }];
    const json = JSON.stringify({ schema_version: 2, data: issue_rows });
    mockedSpawn.mockReturnValueOnce(makeFakeProc(json, '', 0));

    const res = await runBdJson(['list', '--json']);

    expect(res).toEqual({
      ok: true,
      data: issue_rows,
      protocol: { format: 'envelope', schema_version: 2 }
    });
  });

  test('rejects invalid JSON at exit zero', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('not-json', '', 0));

    const res = await runBdJson(['list', '--json']);

    expect(res).toMatchObject({
      ok: false,
      error: { code: 'bd_json_invalid' }
    });
    expect('data' in res).toBe(false);
  });

  test('non-zero exit fails with the exit code in its details', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'oops', 2));

    const res = await runBdJson(['list', '--json']);

    expect(res).toMatchObject({
      ok: false,
      error: { code: 'bd_exit_error', details: { exit_code: 2 } }
    });
    expect(res.ok === false && res.error.message).toContain('oops');
  });
});

describe('kvGetJson', () => {
  test.each(['', 'not-json{'])(
    'retains found for an unusable stored value %s',
    async (value) => {
      mockedSpawn.mockReturnValueOnce(
        makeFakeProc(JSON.stringify({ found: true, value }), '', 0)
      );

      const res = await kvGetJson('workflow_session_defaults');

      expect(res.found).toBe(true);
      expect(res.ok).toBe(true);
      expect(res.value).toBeUndefined();
    }
  );
  test('returns the parsed object for a stored JSON value', async () => {
    const payload = JSON.stringify({
      found: true,
      key: 'workflow_session_defaults',
      value: JSON.stringify({ schema: 1, workflow_mode: 'fast_track' })
    });
    mockedSpawn.mockReturnValueOnce(makeFakeProc(payload, '', 0));

    const res = await kvGetJson('workflow_session_defaults');

    expect(res.ok).toBe(true);
    expect(res.value).toEqual({ schema: 1, workflow_mode: 'fast_track' });
    expect(res.found).toBe(true);
  });

  test('returns a stored JSON value from a schema v2 envelope', async () => {
    const stored_value = { schema: 1, workflow_mode: 'fast_track' };
    const payload = JSON.stringify({
      schema_version: 2,
      data: {
        found: true,
        key: 'workflow_session_defaults',
        value: JSON.stringify(stored_value)
      }
    });
    mockedSpawn.mockReturnValueOnce(makeFakeProc(payload, '', 0));

    const res = await kvGetJson('workflow_session_defaults');

    expect(res).toEqual({ ok: true, found: true, value: stored_value });
  });

  test('calls bd kv get with the json flag', async () => {
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ found: false, value: '' }), '', 0)
    );

    await kvGetJson('workflow_session_defaults');

    const args = mockedSpawn.mock.calls[0][1];
    expect(args.slice(-4)).toEqual([
      'kv',
      'get',
      'workflow_session_defaults',
      '--json'
    ]);
  });

  test('returns undefined value when the key is absent', async () => {
    // Real bd prints the `{found: false}` envelope AND exits 1 for a missing
    // key — the envelope is authoritative over the exit code.
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ found: false, value: '' }), '', 1)
    );

    const res = await kvGetJson('workflow_session_defaults');

    expect(res.ok).toBe(true);
    expect(res.value).toBeUndefined();
    expect(res.warning).toBeUndefined();
    expect(res.found).toBe(false);
  });

  test('returns undefined value when the key is absent with exit 0', async () => {
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ found: false, value: '' }), '', 0)
    );

    const res = await kvGetJson('workflow_session_defaults');

    expect(res.ok).toBe(true);
    expect(res.value).toBeUndefined();
    expect(res.warning).toBeUndefined();
    expect(res.found).toBe(false);
  });

  test('returns undefined value plus a warning when the value is unparsable', async () => {
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ found: true, value: 'not-json{' }), '', 0)
    );

    const res = await kvGetJson('workflow_session_defaults');

    expect(res.ok).toBe(true);
    expect(res.value).toBeUndefined();
    expect(res.warning).toBe('kv_value_unparsable');
  });

  test('returns undefined value plus a warning when the value is not an object', async () => {
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ found: true, value: '[1,2]' }), '', 0)
    );

    const res = await kvGetJson('workflow_session_defaults');

    expect(res.value).toBeUndefined();
    expect(res.warning).toBe('kv_value_unparsable');
  });

  test('fails closed on invalid JSON at exit zero instead of reading absent', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('not-json', '', 0));

    const res = await kvGetJson('workflow_session_defaults');

    expect(res).toEqual({ ok: false, error: 'bd_json_invalid' });
  });

  test('fails closed on a payload without a boolean found flag', async () => {
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ key: 'k', value: '{}' }), '', 0)
    );

    const res = await kvGetJson('workflow_session_defaults');

    expect(res).toEqual({ ok: false, error: 'bd_json_shape_invalid' });
  });

  test('fails closed on an unsupported envelope schema', async () => {
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ schema_version: 3, data: {} }), '', 0)
    );

    const res = await kvGetJson('workflow_session_defaults');

    expect(res).toEqual({ ok: false, error: 'bd_json_schema_unsupported' });
  });

  test('keeps the exit-1 absent record a successful empty read', async () => {
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(JSON.stringify({ found: false }), '', 1)
    );

    const res = await kvGetJson('workflow_session_defaults');

    expect(res).toEqual({ ok: true, found: false, value: undefined });
  });

  test('propagates a bd failure to the caller', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'db locked', 3));

    const res = await kvGetJson('workflow_session_defaults');

    expect(res.ok).toBe(false);
    expect(res.error).toContain('db locked');
  });
});

describe('kvSetJson', () => {
  test('writes the value as a JSON string argument', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', '', 0));

    const res = await kvSetJson('workflow_session_defaults', {
      schema: 1,
      workflow_mode: 'standard'
    });

    expect(res.ok).toBe(true);
    expect(mockedSpawn.mock.calls[0][1].slice(-3)).toEqual([
      'set',
      'workflow_session_defaults',
      JSON.stringify({ schema: 1, workflow_mode: 'standard' })
    ]);
  });

  test('round-trips a written value through kvGetJson', async () => {
    const written = { schema: 1, impl_dispatch: 'main' };
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', '', 0));
    mockedSpawn.mockReturnValueOnce(
      makeFakeProc(
        JSON.stringify({ found: true, value: JSON.stringify(written) }),
        '',
        0
      )
    );

    await kvSetJson('workflow_session_defaults', written);
    const res = await kvGetJson('workflow_session_defaults');

    expect(res.value).toEqual(written);
  });

  test('propagates a bd write failure to the caller', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'read-only db', 1));

    const res = await kvSetJson('workflow_session_defaults', { schema: 1 });

    expect(res.ok).toBe(false);
    expect(res.error).toContain('read-only db');
  });
});

describe('runShell', () => {
  test('runs given binary with args without sandbox prepend', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('out', '', 0));
    const res = await runShell('git', ['pull', '--rebase', '--autostash'], {
      cwd: '/repo-a'
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('out');

    const callArgs = mockedSpawn.mock.calls[0];
    expect(callArgs[0]).toBe('git');
    expect(callArgs[1]).toEqual(['pull', '--rebase', '--autostash']);
    expect(callArgs[2].cwd).toBe('/repo-a');
    expect(callArgs[2].shell).toBe(false);
  });

  test('returns stderr and non-zero code on failure', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'CONFLICT (content)', 1));
    const res = await runShell('git', ['pull'], { cwd: '/repo-a' });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('CONFLICT');
  });

  test('normalizes ENOENT to non-zero code', async () => {
    const cp = /** @type {any} */ (new EventEmitter());
    cp.stdout = new PassThrough();
    cp.stderr = new PassThrough();
    setTimeout(() => {
      cp.stdout.end();
      cp.stderr.end();
      cp.emit(
        'error',
        Object.assign(new Error('not found'), { code: 'ENOENT' })
      );
    }, 0);
    mockedSpawn.mockReturnValueOnce(cp);

    const res = await runShell('git-missing', ['pull'], { cwd: '/repo-a' });
    expect(res.code).not.toBe(0);
  });

  test('writes the input option to stdin and closes it', async () => {
    const cp = /** @type {any} */ (new EventEmitter());
    const stdin = new PassThrough();
    /** @type {string[]} */
    const written = [];
    stdin.on('data', (chunk) => written.push(String(chunk)));
    cp.stdin = stdin;
    cp.stdout = new PassThrough();
    cp.stderr = new PassThrough();
    setTimeout(() => {
      cp.stdout.end();
      cp.stderr.end();
      cp.emit('close', 0);
    }, 5);
    mockedSpawn.mockReturnValueOnce(cp);

    const res = await runShell('session-hub', ['send', 'sid'], {
      input: '마감 지시'
    });

    expect(res.code).toBe(0);
    expect(written.join('')).toBe('마감 지시');
    expect(stdin.writableEnded).toBe(true);
  });

  test('reports the process it started', async () => {
    const child = makeFakeProc('', '', 0);
    child.pid = 4242;
    mockedSpawn.mockReturnValueOnce(child);
    const on_spawn = vi.fn();

    await runShell('git', ['status'], { on_spawn });

    expect(on_spawn).toHaveBeenCalledExactlyOnceWith(4242);
  });

  test('leaves stdin untouched without an input option', async () => {
    const cp = /** @type {any} */ (new EventEmitter());
    cp.stdin = new PassThrough();
    cp.stdout = new PassThrough();
    cp.stderr = new PassThrough();
    setTimeout(() => {
      cp.stdout.end();
      cp.stderr.end();
      cp.emit('close', 0);
    }, 0);
    mockedSpawn.mockReturnValueOnce(cp);

    await runShell('git', ['status']);

    expect(cp.stdin.writableEnded).toBe(false);
  });

  test('does not use bd run queue (parallel git ops)', async () => {
    let active = 0;
    let max_active = 0;
    mockedSpawn.mockImplementation(() => {
      active += 1;
      if (active > max_active) max_active = active;
      const cp = /** @type {any} */ (new EventEmitter());
      cp.stdout = new PassThrough();
      cp.stderr = new PassThrough();
      setTimeout(() => {
        cp.stdout.end();
        cp.stderr.end();
        active -= 1;
        cp.emit('close', 0);
      }, 5);
      return cp;
    });

    await Promise.all([
      runShell('git', ['status'], { cwd: '/r1' }),
      runShell('git', ['status'], { cwd: '/r2' })
    ]);

    expect(max_active).toBe(2);
  });

  test('times out a command by terminating its process group before resolving', async () => {
    const cp = /** @type {any} */ (new EventEmitter());
    cp.pid = 12345;
    cp.stdout = new PassThrough();
    cp.stderr = new PassThrough();
    cp.kill = vi.fn(() => {
      cp.emit('close', null);
    });
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('group already exited');
    });
    mockedSpawn.mockReturnValueOnce(cp);

    try {
      const result = await runShell('git', ['fetch'], {
        cwd: '/repo-a',
        timeout_ms: 1
      });

      expect(result.code).toBe(124);
      if (process.platform !== 'win32') {
        expect(kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
      }
      expect(cp.kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      kill.mockRestore();
    }
  });
});

describe('stderrTail', () => {
  test('returns empty string for empty input', () => {
    expect(stderrTail('')).toBe('');
    expect(stderrTail(null)).toBe('');
    expect(stderrTail(undefined)).toBe('');
  });

  test('returns last non-empty line', () => {
    expect(stderrTail('first\nsecond\n\n')).toBe('second');
  });

  test('truncates very long line to 200 chars', () => {
    const long = 'x'.repeat(500);
    const out = stderrTail(long);
    expect(out.length).toBe(200);
    expect(out.startsWith('xxx')).toBe(true);
  });

  test('handles single-line input without trailing newline', () => {
    expect(stderrTail('only line')).toBe('only line');
  });
});

describe('getGitUserName', () => {
  test('returns git user name on success', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('Alice Smith\n', '', 0));
    const name = await getGitUserName();
    expect(name).toBe('Alice Smith');
  });

  test('returns empty string on failure', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'error', 1));
    const name = await getGitUserName();
    expect(name).toBe('');
  });
});

/**
 * Install a spawn mock whose processes close only when released by the test.
 *
 * @returns {{ started: string[], release: (index: number, stdout?: string) => void, active: () => number, max_active: () => number }}
 */
function installControlledSpawn() {
  /** @type {string[]} */
  const started = [];
  /** @type {Array<(stdout?: string) => void>} */
  const closers = [];
  let active = 0;
  let max_active = 0;
  mockedSpawn.mockImplementation((_bin, _args, opts) => {
    started.push(String(opts.cwd));
    active += 1;
    max_active = Math.max(max_active, active);
    const cp = /** @type {any} */ (new EventEmitter());
    cp.stdout = new PassThrough();
    cp.stderr = new PassThrough();
    closers.push((stdout) => {
      if (stdout) {
        cp.stdout.write(stdout);
      }
      cp.stdout.end();
      cp.stderr.end();
      active -= 1;
      cp.emit('close', 0);
    });
    return cp;
  });
  return {
    started,
    release: (index, stdout) => closers[index](stdout),
    active: () => active,
    max_active: () => max_active
  };
}

/**
 * Let pending promise callbacks and timers run.
 */
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('runBd lanes', () => {
  test('runs two calls for the same cwd one after another', async () => {
    const spawn = installControlledSpawn();

    const first = runBd(['list'], { cwd: '/lane-a' });
    const second = runBd(['show'], { cwd: '/lane-a' });
    await flush();
    const started_before_release = spawn.started.length;
    spawn.release(0);
    await first;
    await flush();
    spawn.release(1);
    await second;

    expect(started_before_release).toBe(1);
    expect(spawn.max_active()).toBe(1);
  });

  test('overlaps two calls for different cwds', async () => {
    const spawn = installControlledSpawn();

    const first = runBd(['list'], { cwd: '/lane-b1' });
    const second = runBd(['list'], { cwd: '/lane-b2' });
    await flush();
    const active = spawn.active();
    spawn.release(0);
    spawn.release(1);
    await Promise.all([first, second]);

    expect(active).toBe(2);
  });

  test('holds a fifth workspace call while four run', async () => {
    const spawn = installControlledSpawn();

    const calls = [1, 2, 3, 4, 5].map((n) =>
      runBd(['list'], { cwd: `/lane-c${n}` })
    );
    await flush();
    const started_at_limit = spawn.started.length;
    spawn.release(0);
    await flush();
    const started_after_release = spawn.started.length;
    for (const index of [1, 2, 3, 4]) {
      spawn.release(index);
    }
    await Promise.all(calls);

    expect([started_at_limit, started_after_release]).toEqual([4, 5]);
  });

  test('serializes calls without cwd on the process.cwd lane', async () => {
    const spawn = installControlledSpawn();

    const first = runBd(['list']);
    const second = runBd(['list'], { cwd: process.cwd() });
    await flush();
    const started_before_release = spawn.started.length;
    spawn.release(0);
    await first;
    await flush();
    spawn.release(1);
    await second;

    expect(started_before_release).toBe(1);
  });

  test('releases the lane and the slot after a thrown spawn', async () => {
    mockedSpawn.mockImplementationOnce(() => {
      throw new Error('spawn exploded');
    });
    mockedSpawn.mockReturnValueOnce(makeFakeProc('ok', '', 0));

    const failed = runBd(['list'], { cwd: '/lane-d' });
    const next = runBd(['list'], { cwd: '/lane-d' });

    await expect(failed).rejects.toThrow('spawn exploded');
    await expect(next).resolves.toMatchObject({ code: 0, stdout: 'ok' });
  });
});

describe('kvListJson', () => {
  test('reads a plain listing into decoded entries', async () => {
    const stdout = JSON.stringify({
      schema_version: 2,
      workflow_session_defaults: JSON.stringify({ schema: 1 }),
      workspace_exec_accounts: JSON.stringify({ claude_account: 'x' })
    });
    mockedSpawn.mockReturnValueOnce(makeFakeProc(stdout, '', 0));

    const res = await kvListJson();

    expect(res).toEqual({
      ok: true,
      entries: {
        workflow_session_defaults: {
          ok: true,
          found: true,
          value: { schema: 1 }
        },
        workspace_exec_accounts: {
          ok: true,
          found: true,
          value: { claude_account: 'x' }
        }
      }
    });
  });

  test('keeps a stored key named __proto__ as an own entry', async () => {
    const stdout = JSON.stringify({
      schema_version: 2,
      ['__proto__']: JSON.stringify({ schema: 1 })
    });
    mockedSpawn.mockReturnValueOnce(makeFakeProc(stdout, '', 0));

    const res = await kvListJson();

    expect(res.ok).toBe(true);
    expect(entryFor(/** @type {any} */ (res).entries, '__proto__')).toEqual({
      ok: true,
      found: true,
      value: { schema: 1 }
    });
  });

  test('calls bd kv list with the json flag', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('{}', '', 0));

    await kvListJson({ cwd: '/kv-list-args' });

    const call = mockedSpawn.mock.calls[0];
    expect(call[1].slice(-3)).toEqual(['kv', 'list', '--json']);
  });

  test('treats a string data value as a stored key', async () => {
    const stdout = JSON.stringify({
      schema_version: 2,
      data: JSON.stringify({ a: 1 })
    });
    mockedSpawn.mockReturnValueOnce(makeFakeProc(stdout, '', 0));

    const res = await kvListJson();

    expect(res).toEqual({
      ok: true,
      entries: { data: { ok: true, found: true, value: { a: 1 } } }
    });
  });

  test('unwraps an envelope whose data is an object', async () => {
    const stdout = JSON.stringify({
      schema_version: 2,
      data: { repo_health: JSON.stringify({ ok: true }) }
    });
    mockedSpawn.mockReturnValueOnce(makeFakeProc(stdout, '', 0));

    const res = await kvListJson();

    expect(res).toEqual({
      ok: true,
      entries: { repo_health: { ok: true, found: true, value: { ok: true } } }
    });
  });

  test('reads an empty string value as found without a warning', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('{"k":""}', '', 0));

    const res = await kvListJson();

    expect(res).toEqual({
      ok: true,
      entries: { k: { ok: true, found: true, value: undefined } }
    });
  });

  test('warns on a stored value that is not a JSON object', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('{"k":"[1,2]"}', '', 0));

    const res = await kvListJson();

    expect(res).toEqual({
      ok: true,
      entries: {
        k: {
          ok: true,
          found: true,
          value: undefined,
          warning: 'kv_value_unparsable'
        }
      }
    });
  });

  test('fails on a non-zero exit with the bd message', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('', 'db locked', 1));

    const res = await kvListJson();

    expect(res).toEqual({ ok: false, error: 'db locked' });
  });

  test('fails closed on a non-string entry value', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('{"k":5}', '', 0));

    const res = await kvListJson();

    expect(res.ok).toBe(false);
  });

  test('fails closed on a non-object payload', async () => {
    mockedSpawn.mockReturnValueOnce(makeFakeProc('[]', '', 0));

    const res = await kvListJson();

    expect(res.ok).toBe(false);
  });

  test.each(['', 'not-json{', '[1]', '{"schema":1}'])(
    'decodes %s exactly like kvGetJson',
    async (value) => {
      mockedSpawn.mockReturnValueOnce(
        makeFakeProc(JSON.stringify({ found: true, key: 'k', value }), '', 0)
      );
      mockedSpawn.mockReturnValueOnce(
        makeFakeProc(JSON.stringify({ k: value }), '', 0)
      );

      const single = await kvGetJson('k');
      const listed = await kvListJson();

      expect(listed.ok && listed.entries.k).toEqual(single);
    }
  );
});

describe('entryFor', () => {
  test('returns an absent read for a missing key', () => {
    const entry = entryFor({}, 'missing');

    expect(entry).toEqual({ ok: true, found: false, value: undefined });
  });
});
