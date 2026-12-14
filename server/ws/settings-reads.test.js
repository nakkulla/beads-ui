import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { kvGetJson, kvSetJson } from '../bd.js';
import { registerWorkspace } from '../registry-watcher.js';
import { SESSION_DEFAULTS_KV_KEY } from '../session-defaults.js';
import { WORKSPACE_ACCOUNTS_KV_KEY } from '../workspace-accounts.js';
import { setConnWorkspace } from './context.js';
import {
  handleGetSessionDefaults,
  handleGetWorkspaceAccounts
} from './session-defaults-handlers.js';

const { spawnBd, helper } = vi.hoisted(() => ({
  spawnBd: vi.fn(),
  helper: vi.fn()
}));
vi.mock('node:child_process', async (original) => ({
  .../** @type {typeof import('node:child_process')} */ (await original()),
  spawn: spawnBd,
  execFile: helper
}));

test('shares concurrent panel reads only within one authorized workspace and write revision', async ({
  onTestFinished
}) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'settings-reads-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    removeTempDir(root);
  });
  vi.stubEnv('HOME', root);
  vi.stubEnv('BEADS_DB', undefined);
  const other = mkdtempSync(path.join(root, 'other-'));
  registerWorkspace({ path: root, database: root });
  registerWorkspace({ path: other, database: other });
  const original = { schema: 1, impl_runtime: 'claude' };
  const updated = { schema: 1, impl_runtime: 'codex' };
  let stored = JSON.stringify(original);
  /** @type {string[]} */
  const commands = [];
  spawnBd.mockImplementation((_bin, args, options) => {
    const [, operation, key, value] = args.slice(-4);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough()
    });
    const accounts = key === WORKSPACE_ACCOUNTS_KV_KEY;
    const local = options.cwd === root;
    commands.push(local ? (accounts ? 'accounts' : operation) : 'other');
    if (operation === 'set') {
      stored = value;
    }
    const record = {
      schema_version: 2,
      key,
      found: !accounts,
      value: accounts ? '' : local ? stored : JSON.stringify(original)
    };
    setImmediate(() => {
      child.stdout.end(operation === 'get' ? JSON.stringify(record) : '');
      child.emit('close', accounts ? 1 : 0);
    });
    return child;
  });
  const url = 'https://worker.invalid';
  helper.mockImplementation((_bin, argv, _options, callback) => {
    const result = {
      schema: 1,
      root: argv[2],
      effective_url: url,
      source: 'common',
      common: { value: url, state: 'configured', revision: '0'.repeat(64) },
      warnings: []
    };
    setImmediate(() => callback(null, JSON.stringify(result)));
    return {};
  });
  /** @type {Map<string, any>} */
  const replies = new Map();
  const ws = /** @type {any} */ ({
    /** @param {string} text */
    send(text) {
      const reply = JSON.parse(text);
      replies.set(reply.id, reply);
    }
  });
  setConnWorkspace(ws, { root_dir: root, db_path: root });
  /**
   * @param {string} id
   * @param {string} [root_dir]
   */
  const load = (id, root_dir) =>
    handleGetSessionDefaults(ws, {
      id,
      type: 'get-session-defaults',
      payload: { root_dir }
    });
  /** @param {string} id */
  const accounts = (id) =>
    handleGetWorkspaceAccounts(ws, {
      id,
      type: 'get-workspace-accounts',
      payload: {}
    });

  const reads = [
    load('worker'),
    accounts('a'),
    load('monitor', root),
    accounts('b'),
    load('denied', path.join(root, 'hidden')),
    kvSetJson(SESSION_DEFAULTS_KV_KEY, updated, { cwd: root }),
    load('updated'),
    load('updated-copy', root)
  ];
  const readback = kvGetJson(SESSION_DEFAULTS_KV_KEY, { cwd: root });
  await Promise.all([...reads, readback, load('other', other)]);
  await load('reopen');

  expect(commands.filter((cmd) => cmd !== 'other')).toEqual([
    'get',
    'accounts',
    'set',
    'get',
    'get',
    'get'
  ]);
  expect(await readback).toMatchObject({ ok: true, value: updated });
  expect(replies.get('denied').error.code).toBe('bad_request');
  for (const id of [
    'worker',
    'monitor',
    'other',
    'updated',
    'updated-copy',
    'reopen'
  ]) {
    const before = ['worker', 'monitor', 'other'].includes(id);
    expect(replies.get(id)).toMatchObject({
      ok: true,
      payload: {
        values: { impl_runtime: before ? 'claude' : 'codex' },
        warnings: [],
        worker_url: { status: 'ok', effective_url: url }
      }
    });
  }
  for (const id of ['a', 'b']) {
    expect(replies.get(id).payload).toEqual({
      state: 'absent',
      values: {},
      warnings: []
    });
  }
});
