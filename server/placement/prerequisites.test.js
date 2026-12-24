import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { waitReader } from '../../app/utils/placement/lane-order.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { registerWorkspace } from '../registry-watcher.js';
import {
  __resetForeignBlockerCachesForTest,
  cachedIssuePrefixFor,
  prewarmIssuePrefix
} from '../worker/foreign-blocker-status.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import { cachedWaits, readWaits, writePrerequisites } from './prerequisites.js';

const bd = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../bd.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  runBdJsonProjected: bd.run
}));

/** @type {string} */
let dir;
/** @type {string} */
let app;
/** @type {string} */
let ops;
/** @type {Record<string, { status?: string, blocks?: string[] }>} */
let issues;
/** @type {Set<string>} */
let unreadable;

/** @param {string} id */
function issue(id) {
  return {
    id,
    status: issues[id].status || 'open',
    dependencies: (issues[id].blocks || []).map((depends_on_id) => ({
      issue_id: id,
      depends_on_id,
      type: 'blocks'
    }))
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-prerequisites-'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('XDG_STATE_HOME', dir);
  app = path.join(dir, 'app');
  ops = path.join(dir, 'ops');
  issues = {};
  unreadable = new Set();
  __resetForeignBlockerCachesForTest();
  __resetWorkerRuntimeForTest();
  registerWorkspace({ path: app, database: 'app' });
  registerWorkspace({ path: ops, database: 'ops' });
  bd.run.mockImplementation(async (family, args, { cwd }) => {
    if (family === 'config') {
      return {
        ok: true,
        data: { issue_prefix: { [app]: 'UI', [ops]: 'my-ops' }[cwd] || null }
      };
    }
    if (unreadable.has(cwd)) {
      return { ok: false, error: { code: 'bd_exit_error' } };
    }
    return args[0] === 'show'
      ? { ok: true, data: issue(args[1]) }
      : {
          ok: true,
          data: args[2]
            .split(',')
            .filter((/** @type {string} */ id) => issues[id])
            .map(issue)
        };
  });
});

afterEach(() => {
  __resetForeignBlockerCachesForTest();
  __resetWorkerRuntimeForTest();
  bd.run.mockReset();
  vi.unstubAllEnvs();
  removeTempDir(dir);
});

/**
 * @param {string} from
 * @param {string} to
 */
async function waitsFor(from, to) {
  return waitReader(await readWaits(app, [from, to]))(from, to);
}

test('follows a chain through two repositories and an unqueued bead', async () => {
  issues = {
    'UI-last': { blocks: ['my-ops-1'] },
    'my-ops-1': { blocks: ['UI-between'] },
    'UI-between': { blocks: ['my-ops-2'] },
    'my-ops-2': { blocks: ['UI-first'] },
    'UI-first': {}
  };

  expect(await waitsFor('UI-last', 'UI-first')).toBe(true);
});

test('ends a chain at a closed bead', async () => {
  issues = {
    'UI-last': { blocks: ['my-ops-1'] },
    'my-ops-1': { status: 'closed', blocks: ['UI-first'] },
    'UI-first': {}
  };

  expect(await waitsFor('UI-last', 'UI-first')).toBe(false);
});

test('keeps an unreadable prerequisite without assuming what is behind it', async () => {
  issues = {
    'UI-last': { blocks: ['my-ops-1'] },
    'my-ops-1': { blocks: ['UI-first'] },
    'UI-first': {}
  };
  unreadable.add(ops);

  const waits = await readWaits(app, ['UI-last', 'UI-first']);

  expect(waits).toEqual([{ blocker: 'my-ops-1', blockee: 'UI-last' }]);
});

test('keeps a prerequisite no registered repository owns', async () => {
  issues = { 'UI-last': { blocks: ['elsewhere-1'] } };

  const waits = await readWaits(app, ['UI-last']);

  expect(waits).toEqual([{ blocker: 'elsewhere-1', blockee: 'UI-last' }]);
});

test('reads each bead of a prerequisite cycle once', async () => {
  issues = {
    'UI-a': { blocks: ['my-ops-1'] },
    'my-ops-1': { blocks: ['my-ops-2'] },
    'my-ops-2': { blocks: ['my-ops-1'] }
  };

  await readWaits(app, ['UI-a']);

  const read = bd.run.mock.calls
    .filter(([, args]) => args[0] === 'list')
    .flatMap(([, args]) => args[2].split(','));
  expect(read).toEqual(['UI-a', 'my-ops-1', 'my-ops-2']);
});

test('counts the beads ahead in the serial lane of the other repository', async () => {
  issues = {
    'UI-last': { blocks: ['my-ops-2'] },
    'my-ops-1': { blocks: ['UI-first'] },
    'my-ops-2': {},
    'UI-first': {}
  };
  const { queueStore } = getWorkerRuntime();
  ['my-ops-1', 'my-ops-2'].forEach((bead_id, expected_revision) =>
    queueStore.place(ops, { bead_id, lane: 's1', expected_revision })
  );

  expect(await waitsFor('UI-last', 'UI-first')).toBe(true);
});

test('learns a chain from the caches once the other repository answers', async () => {
  issues = { 'my-ops-1': { blocks: ['UI-first'] } };
  prewarmIssuePrefix(ops, app);
  await vi.waitFor(() => expect(cachedIssuePrefixFor(ops)).toBe('my-ops'));
  const blocked_by = { 'UI-last': ['my-ops-1'], 'UI-first': [] };

  const cold = cachedWaits(app, blocked_by);

  expect(waitReader(cold)('UI-last', 'UI-first')).toBe(false);
  await vi.waitFor(() =>
    expect(
      waitReader(cachedWaits(app, blocked_by))('UI-last', 'UI-first')
    ).toBe(true)
  );
});

/** UI-a waits for my-ops-2, and my-ops-1 waits for the incoming UI-b. */
function seatFirst() {
  issues = {
    'UI-a': { blocks: ['my-ops-2'] },
    'UI-b': {},
    'my-ops-1': { blocks: ['UI-b'] },
    'my-ops-2': {}
  };
  getWorkerRuntime().queueStore.place(app, {
    bead_id: 'UI-a',
    lane: 's1',
    expected_revision: 0
  });
}

/** Seat my-ops-1 ahead of my-ops-2 in the other repository's lane. */
function lineUpOps() {
  const { queueStore } = getWorkerRuntime();
  ['my-ops-1', 'my-ops-2'].forEach((bead_id, expected_revision) =>
    queueStore.place(ops, { bead_id, lane: 's1', expected_revision })
  );
}

test('follows the lane another repository changed during the read', async () => {
  seatFirst();
  const answer = bd.run.getMockImplementation();
  bd.run.mockImplementation(async (family, args, options) => {
    const reply = await answer?.(family, args, options);
    if (args[0] === 'list' && args[2] === 'my-ops-2') {
      lineUpOps();
    }
    return reply;
  });

  const prerequisites = writePrerequisites(app, ['UI-b'], 's1');
  await prerequisites.read();

  expect(waitReader(prerequisites.now() || [])('UI-a', 'UI-b')).toBe(true);
});

test('asks for another read when an unread bead joined the chain after the read', async () => {
  seatFirst();
  const prerequisites = writePrerequisites(app, ['UI-b'], 's1');
  await prerequisites.read();

  lineUpOps();

  expect(prerequisites.now()).toBeNull();
});

test('stops asking once an endless chain has spent its reads', async () => {
  seatFirst();
  bd.run.mockImplementation(async (family, args) =>
    family === 'config'
      ? { ok: true, data: { issue_prefix: 'my-ops' } }
      : {
          ok: true,
          data: args[2].split(',').map((/** @type {string} */ id) => ({
            id,
            status: 'open',
            dependencies: [{ type: 'blocks', depends_on_id: id + '0' }]
          }))
        }
  );
  const prerequisites = writePrerequisites(app, ['UI-b'], 's1');

  expect(await prerequisites.read()).toBe(false);
});
