import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { CLAUDE_GIT_WATCH } from './tool-dependents-check.js';
import {
  runnerProcess,
  sessionQuiescent,
  sessionServices
} from './worker-session.js';

const PROBE = path.join(import.meta.dirname, 'macos-resources.py');
const LOAD_PROBE = `
import contextlib, importlib.util, io, json, sys
file, given = sys.argv[1], json.loads(sys.argv[2])
sys.argv = [file]
spec = importlib.util.spec_from_file_location("probe", file)
probe = importlib.util.module_from_spec(spec)
with contextlib.redirect_stdout(io.StringIO()):
    spec.loader.exec_module(probe)
`;
const GIT = '/usr/bin/git';
const APPLE_GIT = '/Library/Developer/CommandLineTools/usr/bin/git';
const CLAUDE = '/Users/me/.local/share/claude/versions/2.1.354';
const WATCH_ARGS = [
  '-c',
  'core.fsmonitor=',
  '--literal-pathspecs',
  '-c',
  'core.hooksPath=/dev/null',
  'fsmonitor--daemon',
  'run'
];

/**
 * @param {string} body
 * @param {unknown} given
 */
function probe(body, given) {
  return JSON.parse(
    execFileSync(
      'python3',
      ['-IBc', LOAD_PROBE + body, PROBE, JSON.stringify(given)],
      { encoding: 'utf8' }
    )
  );
}

/** @typedef {{ppid:number,start:number,exe:string,args:string[],replaced?:boolean}} KernelRow */

/**
 * Only the three kernel reads are replaced; a `replaced` process answers its
 * second identity read as a different one.
 *
 * @param {Record<string, KernelRow>} rows
 * @returns {number[][]}
 */
function servicesOf(rows) {
  return probe(
    `
from pathlib import Path
rows = {int(pid): row for pid, row in given.items()}
reads = {}
def identity(pid):
    reads[pid] = reads.get(pid, 0) + 1
    row = rows[pid]
    return row["ppid"], row["start"] + (1 if row.get("replaced") and reads[pid] > 1 else 0)
probe.identity = identity
probe.executable = lambda pid: Path(rows[pid]["exe"])
probe.arguments = lambda pid: rows[pid]["args"]
print(json.dumps(probe.services(10, 1000, *[pid for pid in rows if pid != 10])))
`,
    rows
  );
}

/**
 * @param {Record<string, Partial<KernelRow>>} [changes]
 * @returns {Record<string, KernelRow>}
 */
function watchedRunner(changes = {}) {
  const shell = ['/bin/sh', '-c', CLAUDE_GIT_WATCH, 'sh', GIT, ...WATCH_ARGS];
  /** @type {Record<string, KernelRow>} */
  const rows = {
    10: { ppid: 1, start: 1000, exe: CLAUDE, args: ['claude'] },
    20: { ppid: 10, start: 2000, exe: '/bin/bash', args: shell },
    21: {
      ppid: 20,
      start: 2001,
      exe: APPLE_GIT,
      args: [APPLE_GIT, ...WATCH_ARGS]
    },
    22: { ppid: 20, start: 2002, exe: '/bin/bash', args: shell }
  };
  for (const [pid, change] of Object.entries(changes)) {
    rows[pid] = { ...rows[pid], ...change };
  }
  return rows;
}

/**
 * @param {Record<string, Partial<KernelRow>>} [changes]
 * @returns {Record<string, KernelRow>}
 */
function sleepGuardedRunner(changes = {}) {
  /** @type {Record<string, KernelRow>} */
  const rows = {
    10: { ppid: 1, start: 1000, exe: CLAUDE, args: ['claude'] },
    40: {
      ppid: 10,
      start: 4000,
      exe: '/usr/bin/caffeinate',
      args: ['caffeinate', '-i', '-t', '300']
    }
  };
  for (const [pid, change] of Object.entries(changes)) {
    rows[pid] = { ...rows[pid], ...change };
  }
  return rows;
}

/**
 * A real process tree: a runner whose executable sits where Claude Code
 * installs itself and which starts the same Git watcher.
 *
 * @param {{task?: boolean}} [options]
 */
async function startClaudeRunner(options = {}) {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-git-watch-'))
  );
  const runner = path.join(home, 'claude', 'versions', '9.9.9');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.dirname(runner), { recursive: true });
  fs.copyFileSync(process.execPath, runner, fs.constants.COPYFILE_FICLONE);
  execFileSync(GIT, ['init', '-q', repo]);
  const child = spawn(
    runner,
    [
      '-e',
      `
const { spawn } = require('node:child_process');
const [args, task] = JSON.parse(process.argv[1]);
spawn('/bin/sh', args, { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
if (task) spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`,
      JSON.stringify([
        ['-c', CLAUDE_GIT_WATCH, 'sh', GIT, ...WATCH_ARGS],
        !!options.task
      ])
    ],
    { cwd: repo, stdio: 'ignore' }
  );
  const pid = Number(child.pid);
  onTestFinished(async () => {
    const pids = descendantRows(pid).map((row) => row.pid);
    child.kill('SIGKILL');
    // The closed pipe stops the watcher, as when Claude Code exits.
    await vi.waitFor(
      () =>
        expect(
          processTable().filter(
            (row) => pids.includes(row.pid) && !row.command.includes('sleep')
          )
        ).toEqual([]),
      { timeout: 5000 }
    );
    for (const row of processTable()) {
      if (pids.includes(row.pid)) {
        process.kill(row.pid, 'SIGKILL');
      }
    }
    removeTempDir(home);
  });
  await vi.waitFor(
    () =>
      expect(
        descendantRows(pid)
          .map((row) => path.basename(row.command))
          .sort()
      ).toEqual(['git', 'sh', 'sh', ...(options.task ? ['sleep'] : [])]),
    { timeout: 10000, interval: 100 }
  );
  const pids = [pid, ...descendantRows(pid).map((row) => row.pid)];
  const started = probe(
    'print(json.dumps([[pid, probe.identity(pid)[1]] for pid in given]))',
    pids
  );
  return { owner: started[0], descendants: started.slice(1) };
}

function processTable() {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => {
      const [pid, ppid, ...command] = line.trim().split(/\s+/);
      return {
        pid: Number(pid),
        ppid: Number(ppid),
        command: command.join(' ')
      };
    });
}

/**
 * @param {number} pid
 * @returns {ReturnType<typeof processTable>}
 */
function descendantRows(pid) {
  const table = processTable();
  /**
   * @param {number} parent
   * @returns {ReturnType<typeof processTable>}
   */
  const below = (parent) =>
    table
      .filter((row) => row.ppid === parent)
      .flatMap((row) => [row, ...below(row.pid)]);
  return below(pid);
}

describe.runIf(process.platform === 'darwin')('standing services', () => {
  test('W5 reads the runner start from the kernel below the bootstrap', async () => {
    const { owner } = await startClaudeRunner();
    const leader = probe(
      'print(json.dumps([given, probe.identity(given)[1]]))',
      process.pid
    );

    const runner = runnerProcess(leader, '9.9.9');

    expect(runner).toEqual(owner);
  });

  test('recognizes the Claude git watch group as standing services', async () => {
    const { owner, descendants } = await startClaudeRunner();

    const services = sessionServices(owner, processTable());

    expect(services.sort()).toEqual(descendants.sort());
  }, 30000);

  test('treats a session with only the git watch group as stopped', async () => {
    const { owner, descendants } = await startClaudeRunner();
    /** @type {{owner:number[],service_children?:number[][]}} */
    const current = { owner };

    const stopped = sessionQuiescent(current);

    expect(stopped).toBe(true);
    expect(current.service_children?.sort()).toEqual(descendants.sort());
  }, 30000);

  test('keeps a session busy while a task runs beside the git watch group', async () => {
    const { owner } = await startClaudeRunner({ task: true });

    const stopped = sessionQuiescent({ owner });

    expect(stopped).toBe(false);
  }, 30000);

  test('accepts the git the watcher names outside the Apple tools', () => {
    const git = fs.realpathSync(process.execPath);
    const shell = ['/bin/sh', '-c', CLAUDE_GIT_WATCH, 'sh', git, ...WATCH_ARGS];

    const services = servicesOf(
      watchedRunner({
        20: { args: shell },
        21: { exe: git, args: [git, ...WATCH_ARGS] },
        22: { args: shell }
      })
    );

    expect(services).toEqual([
      [20, 2000],
      [21, 2001],
      [22, 2002]
    ]);
  });

  test.each([
    [
      'another process inside the group',
      { 23: { ppid: 20, start: 2003, exe: '/bin/sleep', args: ['sleep'] } }
    ],
    [
      'a process started by the watcher',
      { 23: { ppid: 21, start: 2003, exe: '/bin/sleep', args: ['sleep'] } }
    ],
    ['a stopper that runs something else', { 22: { args: ['/bin/sh'] } }],
    ['a git from an unexpected path', { 21: { exe: '/tmp/git' } }],
    ['a shell from an unexpected path', { 20: { exe: '/tmp/sh' } }],
    ['a runner other than Claude Code', { 10: { exe: '/opt/bin/codex' } }],
    ['a member replaced during the check', { 21: { replaced: true } }],
    ['a wrapper replaced during the check', { 20: { replaced: true } }]
  ])('rejects %s', (_name, changes) => {
    const services = servicesOf(
      watchedRunner(/** @type {Record<string, Partial<KernelRow>>} */ (changes))
    );

    expect(services).toEqual([]);
  });

  test.each([
    ['another git command', ['commit', '-m', 'x', 'fsmonitor--daemon', 'run']],
    ['an unknown git option', ['--exec-path=/tmp', 'fsmonitor--daemon', 'run']],
    ['a stopped watcher command', ['fsmonitor--daemon', 'stop']]
  ])('rejects %s in the watcher shell', (_name, args) => {
    const shell = ['/bin/sh', '-c', CLAUDE_GIT_WATCH, 'sh', GIT, ...args];

    const services = servicesOf(
      watchedRunner({
        20: { args: shell },
        21: { args: [APPLE_GIT, ...args] },
        22: { args: shell }
      })
    );

    expect(services).toEqual([]);
  });

  test('rejects a group whose shells run another script', () => {
    const shell = ['/bin/sh', '-c', 'make; "$@"', 'sh', GIT, ...WATCH_ARGS];

    const services = servicesOf(
      watchedRunner({ 20: { args: shell }, 22: { args: shell } })
    );

    expect(services).toEqual([]);
  });

  test('accepts the sleep guard Claude Code keeps while it works', () => {
    const services = servicesOf(sleepGuardedRunner());

    expect(services).toEqual([[40, 4000]]);
  });

  test.each([
    [
      'a sleep guard that runs a command',
      { 40: { args: ['caffeinate', '-i', 'make'] } }
    ],
    [
      'a sleep guard without the known time limit',
      { 40: { args: ['caffeinate', '-i'] } }
    ],
    [
      'a sleep guard from an unexpected path',
      { 40: { exe: '/tmp/caffeinate' } }
    ],
    [
      'a sleep guard of another runner',
      { 10: { exe: '/opt/codex/codex', args: ['codex'] } }
    ],
    [
      'a sleep guard with a child',
      { 41: { ppid: 40, start: 4001, exe: '/usr/bin/make', args: ['make'] } }
    ]
  ])('rejects %s', (_name, changes) => {
    const services = servicesOf(
      sleepGuardedRunner(
        /** @type {Record<string, Partial<KernelRow>>} */ (changes)
      )
    );

    expect(services).toEqual([]);
  });

  test('keeps accepting the runner services known before the git watch group', () => {
    const services = servicesOf({
      10: { ppid: 1, start: 1000, exe: '/opt/codex/codex', args: ['codex'] },
      30: {
        ppid: 10,
        start: 3000,
        exe: '/opt/codex/codex-code-mode-host',
        args: []
      },
      31: { ppid: 10, start: 3001, exe: '/bin/sleep', args: ['sleep', '60'] }
    });

    expect(services).toEqual([[30, 3000]]);
  });
});
