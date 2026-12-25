import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi
} from 'vitest';
import { hubAttemptDirectory } from '../server/worker/hub-attempt.js';
import { createLockManager } from '../server/worker/locks.js';
import { effectiveScope } from '../server/worker/verification-rerun.js';
import { createWorktreeManager } from '../server/worker/worktree.js';
import { removeTempDir } from '../test/remove-temp-dir.js';

const RUNNER = fileURLToPath(new URL('./run-verification.js', import.meta.url));
const VITEST = fileURLToPath(
  new URL('../node_modules/vitest/vitest.mjs', import.meta.url)
);
const CORES = os.availableParallelism();
// A Worker session or a nightly job runs this file under its own identity,
// which the checks of a fixture must not inherit.
const OWNER_ENV = [
  'BDUI_ATTEMPT_ID',
  'BDUI_SESSION_CONTROL',
  'BDUI_WORKER_DECISION',
  'BDUI_WORKER_ORIGINAL_ATTEMPT',
  'HERMES_CRON_SESSION'
];
/** @type {string} */
let home;
/** @type {string} */
let cwd;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-lease-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  cwd = path.join(home, 'beads-ui', '.worktrees', 'UI-1');
  fs.mkdirSync(path.join(cwd, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({
      name: 'beads-ui',
      scripts: {
        'ci:verified': 'node scripts/run-verification.js install npm ci'
      }
    })
  );
  fs.writeFileSync(path.join(cwd, 'package-lock.json'), '{}');
  fs.writeFileSync(
    path.join(cwd, 'scripts', 'run-verification.js'),
    'process.exit(99)'
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
  vi.stubEnv('BDUI_SESSION_CONTROL', undefined);
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith('VERIFICATION_') ||
      key === 'VITEST_MAX_WORKERS' ||
      OWNER_ENV.includes(key)
    ) {
      vi.stubEnv(key, undefined);
    }
  }
  fs.writeFileSync(
    path.join(bin, 'verification-resources'),
    `#!/bin/sh
if [ "$1" != run ]; then exit 2; fi
printf "%s\\n" "$@" > "$HOME/lease"
while [ "$1" != -- ]; do
  if [ "$1" = --requested ]; then requested=$2; fi
  shift
done
shift
export VERIFICATION_GRANTED=\${FAKE_GRANT:-$requested} VERIFICATION_MODE=\${FAKE_MODE:-observe}
if [ "$EXPIRE" = yes ]; then export VERIFICATION_DEADLINE_MS=1; fi
exec "$@"
`,
    { mode: 0o755 }
  );
  for (const tool of ['npm', 'vitest']) {
    fs.writeFileSync(
      path.join(bin, tool),
      `#!/bin/sh
printf "%s\\n" "$@" >> "$HOME/command"
if [ "$FAIL_NPM" = yes ]; then echo 'install failure' >&2; exit 3; fi
`,
      { mode: 0o755 }
    );
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(home);
});

/** @param {string} name */
function read(name) {
  const file = path.join(home, name);
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n')
    : [];
}

/** @param {string[]} args */
function runTest(args) {
  const result = spawnSync(
    process.execPath,
    [RUNNER, 'test', 'vitest', ...args],
    { cwd, encoding: 'utf8' }
  );
  expect(result.status, result.stderr).toBe(0);
  const lease = read('lease');
  return {
    requested: Number(lease[lease.indexOf('--requested') + 1]),
    args: read('command')
  };
}

test.each([
  ['full', ['run', '--max-workers', '2', '--reporter', 'dot']],
  ['short', ['run', '--project', 'node', 'one.test.js', '--reporter=dot']]
])(
  'submits the %s Vitest scope without changing the options',
  (scope, args) => {
    const result = runTest(args);
    const lease = read('lease');

    expect(
      lease.slice(lease.indexOf('--scope'), lease.indexOf('--scope') + 2)
    ).toEqual(['--scope', scope]);
    expect(result.args.slice(0, args.length)).toEqual(args);
  }
);

test.each([
  ['full', ['run', '--config', 'candidate.mjs', '--reporter', 'dot']],
  ['short', ['run', '--maxWorkers', '2', 'one.test.js']]
])('classifies the pinned PR adapter argv as %s', (scope, args) => {
  const command = [
    process.execPath,
    RUNNER,
    'managed-child',
    'vitest',
    ...args
  ];

  const actual = effectiveScope('test', command, 'full');

  expect(actual).toBe(scope);
});

test('preserves explicit concurrency above the default in observe', () => {
  const args = ['run', '--maxWorkers=' + String(CORES + 2), 'one.test.js'];

  const result = runTest(args);

  expect(result).toEqual({ requested: CORES + 2, args });
});

test('keeps a filtered watch at its original concurrency without rewriting observe arguments', () => {
  const args = ['one.test.js', '--reporter=dot'];

  const result = runTest(args);

  expect(result).toEqual({
    requested: Math.max(1, Math.floor(CORES / 2)),
    args
  });
});

test.each(['fixed', 'auto'])(
  'caps explicit Vitest workers at the %s grant',
  (mode) => {
    vi.stubEnv('FAKE_MODE', mode);
    vi.stubEnv('FAKE_GRANT', '2');

    const result = runTest(['run', '--max-workers', '8', 'one.test.js']);

    expect(result).toEqual({
      requested: 8,
      args: ['run', '--max-workers', '2', 'one.test.js']
    });
  }
);

test('keeps serial file execution regardless of a following explicit worker count', () => {
  vi.stubEnv('FAKE_MODE', 'auto');

  const result = runTest([
    'run',
    '--no-file-parallelism',
    '--maxWorkers=8',
    'one.test.js'
  ]);

  expect(result).toEqual({
    requested: 1,
    args: ['run', '--no-file-parallelism', '--maxWorkers=1', 'one.test.js']
  });
});

test.each([
  ['a direct run', undefined],
  ['a server check with a silence limit', '600000']
])('queues %s for a seat without a time limit', (_name, idle_ms) => {
  vi.stubEnv('VERIFICATION_IDLE_MS', idle_ms);

  const result = runTest(['run', 'one.test.js']);

  expect(read('lease')).not.toContain('--wait-seconds');
  expect(result.args).toEqual(['run', 'one.test.js']);
});

test('limits the wait for a seat to the time left before an explicit deadline', () => {
  vi.stubEnv('VERIFICATION_IDLE_MS', '600000');
  vi.stubEnv('VERIFICATION_DEADLINE_MS', String(Date.now() + 60_000));

  runTest(['run', 'one.test.js']);

  const lease = read('lease');
  const wait_seconds = Number(lease[lease.indexOf('--wait-seconds') + 1]);
  expect(wait_seconds).toBeGreaterThan(0);
  expect(wait_seconds).toBeLessThanOrEqual(60);
});

test('asks for no seat once an explicit deadline has passed', () => {
  vi.stubEnv('VERIFICATION_DEADLINE_MS', String(Date.now() - 1));

  const result = spawnSync(
    process.execPath,
    [RUNNER, 'test', 'vitest', 'run', 'one.test.js'],
    { cwd, encoding: 'utf8' }
  );

  expect(result.status).toBe(124);
  expect(read('lease')).toEqual([]);
});

test('runs the trusted installer in the fresh beads-ui checkout with the original options and deadline', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toBe('ok');
  const lease = read('lease');
  expect(lease.slice(0, 5)).toEqual([
    'run',
    '--workspace',
    'beads-ui',
    '--kind',
    'install'
  ]);
  expect(Number(lease[lease.indexOf('--wait-seconds') + 1])).toBeGreaterThan(0);
  expect(
    Number(lease[lease.indexOf('--wait-seconds') + 1])
  ).toBeLessThanOrEqual(300);
  expect(read('command')).toEqual([
    'ci',
    '--prefer-offline',
    '--no-audit',
    '--no-fund'
  ]);
});

test('describes each of two installations from its own record until it returns', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  // The host records a wait, then the run, and leaves when told to.
  fs.writeFileSync(
    path.join(home, 'bin', 'verification-resources'),
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const run_id = process.argv[process.argv.indexOf('--run-id') + 1];
const runs = path.join(
  process.env.HOME,
  '.local/state/verification-resources/v1/runs'
);
fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
const file = path.join(
  runs,
  require('node:crypto')
    .createHash('sha256')
    .update('beads-ui\\n' + run_id)
    .digest('hex') + '.json'
);
function publish(state, reason) {
  const at_ms = Date.now();
  fs.writeFileSync(
    file + '.next',
    JSON.stringify({
      version: 1, at_ms, workspace: 'beads-ui', run_id, kind: 'install',
      bead_id: null, attempt_id: null, requested: 1,
      granted: state === 'running' ? 1 : 0, state, reason,
      since_ms: at_ms, next_check_ms: null
    }),
    { mode: 0o600 }
  );
  fs.renameSync(file + '.next', file);
}
publish('waiting', fs.readFileSync('reason', 'utf8'));
setInterval(() => {
  if (fs.existsSync('leave')) {
    process.exit(0);
  }
  if (fs.existsSync('start')) {
    publish('running', null);
  }
}, 20);
`,
    { mode: 0o755 }
  );
  const other = path.join(path.dirname(cwd), 'UI-2');
  fs.cpSync(cwd, other, { recursive: true });
  const manager = createWorktreeManager({ locks: createLockManager() });
  const installs = [
    { path: cwd, reason: 'repo_limit' },
    { path: other, reason: 'reserved' }
  ].map(({ path: directory, reason }) => {
    fs.writeFileSync(path.join(directory, 'reason'), reason);
    const observe = vi.fn();
    return {
      directory,
      observe,
      result: manager.installDependencies({ path: directory, observe })
    };
  });

  for (const [install, state] of /** @type {const} */ ([
    [installs[0], { state: 'waiting', reason: 'repo_limit' }],
    [installs[1], { state: 'waiting', reason: 'reserved' }]
  ])) {
    await vi.waitFor(
      () => expect(install.observe).toHaveBeenLastCalledWith(state),
      10000
    );
  }
  fs.writeFileSync(path.join(cwd, 'start'), '');
  await vi.waitFor(
    () =>
      expect(installs[0].observe).toHaveBeenLastCalledWith({
        state: 'running'
      }),
    10000
  );
  const second = installs[1].observe.mock.lastCall;
  for (const { directory } of installs) {
    fs.writeFileSync(path.join(directory, 'leave'), '');
  }
  const results = await Promise.all(installs.map(({ result }) => result));

  expect(second).toEqual([{ state: 'waiting', reason: 'reserved' }]);
  expect(results).toEqual(['ok', 'ok']);
  expect(vi.getTimerCount()).toBe(0);
});

test('keeps the fresh checkout optional install error visible', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });
  vi.stubEnv('FAIL_NPM', 'yes');

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toBe('failed:install failure');
});

test('starts no install after a lease waits beyond the outer deadline', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });
  vi.stubEnv('EXPIRE', 'yes');

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toMatch(/^failed:/);
  expect(read('command')).toEqual([]);
});

test('preserves plain npm ci for an unrelated checkout advertising a script', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ name: 'other', scripts: { 'ci:verified': 'exit 55' } })
  );

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toBe('ok');
  expect(read('lease')).toEqual([]);
  expect(read('command')).toEqual([
    'ci',
    '--prefer-offline',
    '--no-audit',
    '--no-fund'
  ]);
});

/** @param {Record<string,unknown>} [overrides] */
function managed(overrides = {}) {
  const file = path.join(home, 'request.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      workspace: 'beads-ui',
      route: 'check',
      kind: 'test',
      scope: 'full',
      stage: 'pre-handoff',
      worktree: fs.realpathSync(cwd),
      candidate: 'a'.repeat(64),
      owner: 'session',
      owner_pid: process.pid,
      request_id: 'original',
      ...overrides
    }),
    { mode: 0o600 }
  );
  vi.stubEnv('VERIFICATION_QUEUE_FILE', file);
  fs.writeFileSync(
    path.join(home, 'bin', 'verification-resources'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const argv = process.argv.slice(2);
const write = (value) => console.log(JSON.stringify(value));
const home = process.env.HOME;
if (argv[0] === 'capabilities') {
  if (fs.existsSync(home+'/lost')) process.exit(125);
  write({queue_version:1,features:['submit','status','run','result','yield','cancel','resume','reconcile','retarget']});
} else if (argv[0] === 'queue') {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  const file = home+'/'+request.request_id+'.json.status';
  if (!fs.existsSync(file) && argv[1] === 'submit') {
    fs.writeFileSync(file,JSON.stringify({version:1,state:'waiting',ticket:1,attempt_limit:1,attempts:0,generation:1,kind:'test',scope:request.scope,candidate:request.candidate,base_sha:request.base_sha,accepted_ms:Date.now()-301000,child_live:false}));
  }
  const status = JSON.parse(fs.readFileSync(file));
  if (status.state==='unknown' && argv[1]==='status') {
    status.reads++;
    if (status.release_after===status.reads) status.child_live=false;
    fs.writeFileSync(file,JSON.stringify(status));
  }
  if (argv[1]==='reconcile') {
    fs.appendFileSync(home+'/reconcile',request.request_id+'\\n');
    if(status.reason==='exit_missing' && status.recorded!==null) {
      Object.assign(status,{state:'finished',reason:null,finished_ms:Date.now(),exit:status.recorded});
      fs.writeFileSync(file,JSON.stringify(status));
      write(status);
      process.exit(0);
    }
    if(status.child_live || status.reason!=='child_live') process.exit(125);
    Object.assign(status,{state:'cancelled',reason:null,finished_ms:Date.now(),exit:0});
    fs.writeFileSync(file,JSON.stringify(status));
  }
  // Only a check that wants a second run asks about itself while it runs.
  if(argv[1]==='status' && status.state==='running' && fs.existsSync(home+'/between-runs')) {
    new Function('fs','HOME','require',fs.readFileSync(home+'/between-runs','utf8'))(fs,home,require);
  }
  if(argv[1]==='resume') {
    Object.assign(status,{state:'waiting',reason:null});
    fs.writeFileSync(file,JSON.stringify(status));
  }
  if(argv[1]==='yield'&&status.state==='waiting'){
    status.state='paused';
    status.reason='yielded';
    fs.writeFileSync(file,JSON.stringify(status));
  }
  if(argv[1]==='cancel'){
    status.state='cancelled';
    fs.writeFileSync(file,JSON.stringify(status));
  }
  if (argv[1]==='result' && status.state==='finished') {
    status.confirmed_ms ??= Date.now();
    fs.writeFileSync(file,JSON.stringify(status));
  }
  write(status);
} else if (argv[0] === 'history') {
  if (!fs.existsSync(home+'/history.json')) process.exit(2);
  console.log(fs.readFileSync(home+'/history.json','utf8'));
} else {
  fs.writeFileSync(home+'/lease',argv.join('\\n'));
  const file = home+'/'+argv[argv.indexOf('--request-id')+1]+'.json.status';
  if (!argv.includes('--queue-file') || argv.includes('--wait-seconds') && !process.env.VERIFICATION_DEADLINE_MS) process.exit(124);
  const status = JSON.parse(fs.readFileSync(file));
  if (status.state!=='waiting') process.exit(125);
  const started_ms = Date.now();
  fs.appendFileSync(home+'/starts',argv[argv.indexOf('--request-id')+1]+'\\n');
  if(fs.existsSync(home+'/before-start')) new Function('fs','HOME','require',fs.readFileSync(home+'/before-start','utf8'))(fs,home,require);
  fs.writeFileSync(file,JSON.stringify({...status,state:'running',attempts:1,started_ms,granted:2,child_live:true}));
  const command = argv.slice(argv.indexOf('--')+1);
  // The installed runner starts its child as the leader of a group of its own.
  const result = spawnSync(command[0],command.slice(1),{stdio:'inherit',detached:true,env:{...process.env,VERIFICATION_MODE:'auto',VERIFICATION_GRANTED:'2'}});
  if(fs.existsSync(home+'/pending-group')) {
    const release_after=Number(fs.readFileSync(home+'/pending-group','utf8'));
    fs.writeFileSync(file,JSON.stringify({...status,state:'unknown',reason:'child_live',child_live:true,
      cancelled:true,attempts:1,started_ms,reads:0,release_after}));
    process.exit(125);
  }
  if(fs.existsSync(home+'/lost-exit')) {
    const recorded=JSON.parse(fs.readFileSync(home+'/lost-exit','utf8'));
    fs.writeFileSync(file,JSON.stringify({...status,state:'unknown',reason:'exit_missing',child_live:false,
      attempts:1,started_ms,reads:0,recorded}));
    process.exit(125);
  }
  // A cancellation or a deadline recorded during the run decides its outcome.
  const ended = JSON.parse(fs.readFileSync(file));
  const state = ended.deadline_ms<=Date.now() ? 'expired' : ended.cancelled || ended.state==='cancelled' ? 'cancelled' : 'finished';
  fs.writeFileSync(file,JSON.stringify({...ended,state,child_live:false,finished_ms:Date.now(),exit:result.status}));
  process.exit(result.status ?? 125);
}`
  );
}

/** @param {string[]} [args] */
function finalTest(args = []) {
  return spawnSync(
    process.execPath,
    [RUNNER, 'test', 'vitest', 'run', ...args],
    { cwd, encoding: 'utf8', timeout: 10000 }
  );
}

test('settles a cancelled check only after the remaining group exits without rerunning it', () => {
  managed();
  fs.writeFileSync(path.join(home, 'pending-group'), '3');

  const first = finalTest();
  const settled = JSON.parse(read('original.json.status')[0]);
  vi.stubEnv('VERIFICATION_RUN_ID', 'replacement');
  const duplicate = finalTest();

  expect([first.status, duplicate.status]).toEqual([125, 125]);
  expect(settled).toMatchObject({
    state: 'cancelled',
    child_live: false,
    attempts: 1
  });
  expect(read('reconcile')).toEqual(['original']);
  expect(read('command').filter((arg) => arg === 'run')).toHaveLength(1);
});

test('stops observing a cancelled check that still has a live group without reconciling it', () => {
  managed();
  fs.writeFileSync(path.join(home, 'pending-group'), '0');

  const result = finalTest();
  const pending = JSON.parse(read('original.json.status')[0]);

  expect(result.status, result.stderr).toBe(125);
  expect(pending).toMatchObject({
    state: 'unknown',
    child_live: true,
    attempts: 1
  });
  expect(pending.reads).toBeGreaterThan(1);
  expect(read('reconcile')).toEqual([]);
  expect(read('command').filter((arg) => arg === 'run')).toHaveLength(1);
}, 15000);

test('worker_decision_roundtrip advertises rounds and refuses an older host for a negotiated request', () => {
  managed({
    obligation: 'automatic',
    worker_round: 1,
    worker_repair: { progress_version: 1 }
  });
  const probe = spawnSync(process.execPath, [RUNNER, 'capabilities', '--json']);

  const result = finalTest();

  expect(JSON.parse(probe.stdout.toString()).features).toContain(
    'worker-progress-v1'
  );
  expect(result.status).toBe(125);
  expect(fs.existsSync(path.join(home, 'original.json.status'))).toBe(false);
});

test('starts a managed suite after 301 seconds in the queue and recovers the same exit after a job change', () => {
  managed();
  const first = finalTest(['--maxWorkers=1']);
  vi.stubEnv('VERIFICATION_RUN_ID', 'replacement');
  const again = finalTest(['--maxWorkers=1']);

  expect([first.status, again.status], first.stderr + again.stderr).toEqual([
    0, 0
  ]);
  expect(read('lease')).not.toContain('--wait-seconds');
  expect(read('command').filter((arg) => arg === 'run')).toHaveLength(1);
  expect(read('command')).toContain('--maxWorkers=1');
});

test('keeps a failed child exit across managed duplicate submissions', () => {
  managed();
  vi.stubEnv('FAIL_NPM', 'yes');

  const first = finalTest();
  const second = finalTest();

  expect([first.status, second.status]).toEqual([3, 3]);
  expect(read('command').filter((arg) => arg === 'run')).toHaveLength(1);
});

test('keeps an expired private deadline from starting the command', () => {
  managed({ deadline_ms: 1 });

  const result = finalTest();

  expect(result.status).toBe(124);
  expect(read('command')).toEqual([]);
});

test('blocks an unconfirmed capability probe without starting a second path', () => {
  managed();
  fs.writeFileSync(path.join(home, 'lost'), '');

  const result = finalTest();

  expect(result.status).toBe(125);
  expect(read('lease')).toEqual([]);
});

test('refuses a missing operation context even when another valid descriptor was supplied', () => {
  managed();
  vi.stubEnv('VERIFICATION_PR_CONTEXT', path.join(home, 'missing-operation'));

  const result = finalTest();

  expect(result.status).toBe(125);
  expect(read('command')).toEqual([]);
});

test('rejects an altered owner on a completed private request', () => {
  managed();
  expect(finalTest().status).toBe(0);
  managed({ owner: ['session'] });

  const result = finalTest();

  expect(result.status).toBe(125);
  expect(read('command').filter((value) => value === 'run')).toHaveLength(1);
});

test('reuses only automatic identical inputs and requires the full original capture', () => {
  managed({ obligation: 'automatic' });
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    '#!/bin/sh\necho run >> "$HOME/command"\necho capture'
  );
  const original = finalTest();
  managed({ obligation: 'automatic', request_id: 'second' });
  const attached = finalTest();

  expect(
    [original.status, attached.status],
    original.stderr + attached.stderr
  ).toEqual([0, 0]);
  expect(attached.stdout).toContain('capture');
  expect(read('command')).toEqual(['run']);
  const captures = fs
    .readdirSync(home, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.capture'));
  expect(captures.length).toBeGreaterThan(0);
  for (const file of captures) {
    fs.truncateSync(path.join(home, file));
  }
  expect(finalTest().status).toBe(125);
});

test('runs each check normally without sharing when a worktree link is broken', () => {
  fs.symlinkSync('missing-target', path.join(cwd, 'unresolved-link'));
  managed({ obligation: 'automatic' });
  const first = finalTest();
  managed({ obligation: 'automatic', request_id: 'another' });
  const next = finalTest();

  expect([first.status, next.status]).toEqual([0, 0]);
  expect(read('command').filter((arg) => arg === 'run')).toHaveLength(2);
}, 15000);

test('distinguishes file mode, source, tool, options and independent obligations', () => {
  const file = path.join(cwd, 'extra.js');
  fs.writeFileSync(file, 'one', { mode: 0o600 });
  let index = 0;
  /**
   * @param {string[]} [args]
   * @param {string} [obligation]
   */
  function check(args = [], obligation = 'automatic') {
    managed({ obligation, request_id: 'check-' + index++ });
    const run = finalTest(args);
    expect(run.status, run.stderr).toBe(0);
  }

  check();
  fs.chmodSync(file, 0o700);
  check();
  fs.writeFileSync(file, 'two');
  check();
  fs.appendFileSync(path.join(home, 'bin', 'vitest'), '\n# tool v2\n');
  check();
  check(['--maxWorkers=1']);
  check(['--maxWorkers=1'], 'independent');

  expect(read('command').filter((arg) => arg === 'run')).toHaveLength(6);
}, 20000);

test('renews the 300 second idle timer once per finished test and module', async () => {
  const { watchModules } =
    await import('../server/worker/verification-command.js');
  const reporter = new URL(
    '../server/worker/verification-reporter.js',
    import.meta.url
  );
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import Reporter from ${JSON.stringify(reporter.href)};
       const reporter = new Reporter();
       const module = {id: 'file', moduleId: process.cwd() + '/a.test.js', project: {name: 'node'}};
       reporter.onTestModuleQueued(module);
       for (const id of ['one', 'two']) {
         reporter.onTestCaseResult({id, module, fullName: 'same name'});
       }
       reporter.onTestModuleEnd(module);`
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }
  );
  expect(result.status, result.stderr).toBe(0);
  const [start, first, second, end] = String(result.output[3])
    .trimEnd()
    .split('\n');
  vi.useFakeTimers();
  try {
    for (const completions of [
      [first, second],
      [first, second, end]
    ]) {
      const stop = vi.fn();
      const watch = watchModules(stop);
      watch.receive(start);
      for (const line of completions) {
        vi.advanceTimersByTime(200000);
        watch.receive(line);
      }
      vi.advanceTimersByTime(100000);
      for (const line of [...completions, start, 'log', '{}']) {
        watch.receive(line);
      }

      expect(stop).not.toHaveBeenCalled();
      vi.advanceTimersByTime(200000);
      expect(stop).toHaveBeenCalledTimes(1);
      watch.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

/**
 * Replace the fake tool with one planned outcome per execution.
 *
 * @param {Array<{exit?:number,signal?:string,record?:unknown,output?:string,run?:string}>} plan
 */
function planVitest(plan) {
  fs.writeFileSync(path.join(home, 'plan.json'), JSON.stringify(plan));
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const {HOME, VERIFICATION_MODULES_FILE: file} = process.env;
const index = fs.existsSync(HOME+'/runs') ? fs.readFileSync(HOME+'/runs','utf8').trim().split('\\n').length : 0;
const names = Object.keys(process.env).filter((name) => name.startsWith('VERIFICATION_'));
fs.appendFileSync(HOME+'/runs', JSON.stringify({args:process.argv.slice(2),names})+'\\n');
const step = JSON.parse(fs.readFileSync(HOME+'/plan.json','utf8'))[index];
if (step.record && file) fs.writeFileSync(file, JSON.stringify(step.record), {mode:0o600});
fs.writeSync(1, (step.output ?? 'run '+index)+'\\n');
if (step.run) new Function('fs', 'HOME', 'require', step.run)(fs, HOME, require);
if (step.signal) process.kill(process.pid, step.signal);
else process.exitCode = step.exit;
`
  );
}

/** @returns {Array<{args:string[],names:string[]}>} */
function vitestRuns() {
  return read('runs').map((line) => JSON.parse(line));
}

/**
 * @param {Record<string,string>} states
 * @param {Record<string,unknown>} [extra]
 */
function modules(states, extra = {}) {
  const results = Object.entries(states).map(([file, state]) => ({
    file: path.join(fs.realpathSync(cwd), file),
    project: 'node',
    state
  }));
  return {
    version: 1,
    reason: Object.values(states).includes('failed') ? 'failed' : 'passed',
    total: results.length,
    errors: 0,
    modules: results,
    ...extra
  };
}

/** @returns {any} */
function exitRecord() {
  const dir = path.join(home, '.local', 'state', 'bdui', 'verification-v1');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.exit'));
  expect(files).toHaveLength(1);
  return JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
}

const PARTIAL = { 'a.test.js': 'passed', 'b.test.js': 'failed' };

test('judges an unfiltered managed run even when submitted as short', () => {
  managed({ stage: 'related', scope: 'short' });
  planVitest([
    { exit: 1, record: modules(PARTIAL) },
    { exit: 0, record: modules({ 'b.test.js': 'passed' }) }
  ]);

  const result = finalTest(['--reporter=dot']);

  expect(result.status, result.stderr).toBe(0);
  expect(vitestRuns()).toHaveLength(2);
});

test('passes the same request when its only failed file passes alone', () => {
  managed();
  planVitest([
    { exit: 1, record: modules(PARTIAL) },
    { exit: 0, record: modules({ 'b.test.js': 'passed' }) }
  ]);

  const first = finalTest(['--maxWorkers=1', '--reporter=dot']);
  const duplicate = finalTest(['--maxWorkers=1', '--reporter=dot']);

  expect([first.status, duplicate.status], first.stderr).toEqual([0, 0]);
  expect(vitestRuns()).toHaveLength(2);
  expect(vitestRuns()[1].args.slice(0, 5)).toEqual([
    'run',
    path.join(fs.realpathSync(cwd), 'b.test.js'),
    '--project=node',
    '--maxWorkers=1',
    '--reporter=dot'
  ]);
  expect(JSON.parse(read('original.json.status')[0])).toMatchObject({
    state: 'finished',
    attempts: 1,
    exit: 0
  });
  expect(duplicate.stdout).toContain(
    'warning: retried: b.test.js failed in the full run and passed alone\n'
  );
});

test('keeps a file that also fails alone as the final failure with its file list', () => {
  managed();
  planVitest([
    { exit: 1, record: modules({ ...PARTIAL, 'c.test.js': 'failed' }) },
    { exit: 0, record: modules({ 'b.test.js': 'passed' }) },
    { exit: 1, record: modules({ 'c.test.js': 'failed' }) }
  ]);

  const first = finalTest();
  const duplicate = finalTest();

  expect([first.status, duplicate.status], first.stderr).toEqual([1, 1]);
  expect(vitestRuns()).toHaveLength(3);
  expect(first.stdout).toContain('verification: failed alone: c.test.js\n');
  expect(exitRecord()).toMatchObject({
    exit: 1,
    rerun: {
      version: 1,
      failed: ['c.test.js'],
      retried: ['b.test.js'],
      final: true
    }
  });
});

test.each([
  ['no file record', { exit: 1, record: () => null }, 1],
  [
    'an unhandled error',
    { exit: 1, record: () => modules(PARTIAL, { errors: 1 }) },
    1
  ],
  [
    'an interrupted run',
    { exit: 1, record: () => modules(PARTIAL, { reason: 'interrupted' }) },
    1
  ],
  [
    'a file that never started',
    { exit: 1, record: () => modules({ ...PARTIAL, 'c.test.js': 'pending' }) },
    1
  ],
  [
    'a missing file result',
    { exit: 1, record: () => modules(PARTIAL, { total: 3 }) },
    1
  ],
  [
    'failure of every file',
    { exit: 1, record: () => modules({ 'b.test.js': 'failed' }) },
    1
  ],
  ['a timeout exit', { exit: 124, record: () => modules(PARTIAL) }, 124],
  ['an incomplete exit', { exit: 125, record: () => modules(PARTIAL) }, 125],
  ['a signal', { signal: 'SIGKILL', record: () => modules(PARTIAL) }, 125]
])('keeps the original exit of %s without another run', (_, step, exit) => {
  managed();
  planVitest([{ ...step, record: step.record() }]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(exit);
  expect(vitestRuns()).toHaveLength(1);
  expect(result.stdout).toBe('run 0\n');
});

test('keeps the original failure open when an isolated run gives no result', () => {
  managed();
  planVitest([
    { exit: 1, record: modules({ ...PARTIAL, 'c.test.js': 'failed' }) },
    { signal: 'SIGKILL' }
  ]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(1);
  expect(vitestRuns()).toHaveLength(2);
  expect(exitRecord().rerun).toMatchObject({ failed: [], final: false });
});

test.each([
  [
    'an unhandled error beside a passed file',
    { 'b.test.js': 'passed' },
    { reason: 'failed', errors: 1 }
  ],
  [
    'an unhandled error beside a failed file',
    { 'b.test.js': 'failed' },
    { errors: 1 }
  ],
  ['no failed file', { 'b.test.js': 'passed' }, { reason: 'failed' }]
])(
  'leaves the failure open when the isolated run ends with %s',
  (_, states, extra) => {
    managed();
    planVitest([
      { exit: 1, record: modules(PARTIAL) },
      { exit: 1, record: modules(states, extra) }
    ]);

    const result = finalTest();

    expect(result.status, result.stderr).toBe(1);
    expect(exitRecord().rerun).toMatchObject({ failed: [], final: false });
  }
);

test('records each file that passed alone as one retried item for the common runner', () => {
  managed();
  planVitest([
    { exit: 1, record: modules({ ...PARTIAL, 'c.test.js': 'failed' }) },
    { exit: 0, record: modules({ 'b.test.js': 'passed' }) },
    { exit: 1, record: modules({ 'c.test.js': 'failed' }) }
  ]);
  const file = path.join(home, 'warnings', 'items.json');
  vi.stubEnv('VERIFICATION_WARNING_FILE', file);

  finalTest();

  const item = createHash('sha256').update('beads-ui:node:b.test.js');
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
    version: 1,
    items: { [item.digest('hex')]: 'retried' }
  });
});

test('marks a retried file seen three times in the recorded week', () => {
  managed();
  planVitest([
    { exit: 1, record: modules(PARTIAL) },
    { exit: 0, record: modules({ 'b.test.js': 'passed' }) }
  ]);
  const item = createHash('sha256').update('beads-ui:node:b.test.js');
  fs.writeFileSync(
    path.join(home, 'history.json'),
    JSON.stringify({
      version: 1,
      warning_items: {
        [item.digest('hex')]: { total: 4, retried: 1, baseline: 1, advisory: 2 }
      }
    })
  );

  const result = finalTest();

  expect(result.stdout).toContain('passed alone repeated=3\n');
});

test('keeps the verdict when the warning record cannot be written', () => {
  managed();
  planVitest([
    { exit: 1, record: modules(PARTIAL) },
    { exit: 0, record: modules({ 'b.test.js': 'passed' }) }
  ]);
  const dir = path.join(home, 'unsafe');
  fs.mkdirSync(dir);
  // A restrictive umask would otherwise make this directory private.
  fs.chmodSync(dir, 0o755);
  vi.stubEnv('VERIFICATION_WARNING_FILE', path.join(dir, 'items.json'));

  const result = finalTest();

  expect(result.status, result.stderr).toBe(0);
  expect(fs.readdirSync(dir)).toEqual([]);
  expect(result.stdout).toContain(
    'verification: warn: warning items unavailable\n'
  );
});

test('shares an automatic result across private warning and verdict paths', () => {
  managed({ obligation: 'automatic' });
  planVitest([{ exit: 0 }]);
  vi.stubEnv('VERIFICATION_WARNING_FILE', path.join(home, 'one', 'items'));
  vi.stubEnv('VERIFICATION_VERDICT_FILE', path.join(home, 'one', 'verdict'));
  const first = finalTest();
  managed({ obligation: 'automatic', request_id: 'second' });
  vi.stubEnv('VERIFICATION_WARNING_FILE', path.join(home, 'two', 'items'));
  vi.stubEnv('VERIFICATION_VERDICT_FILE', path.join(home, 'two', 'verdict'));

  const second = finalTest();

  expect([first.status, second.status], second.stderr).toEqual([0, 0]);
  expect(vitestRuns()).toHaveLength(1);
  expect(vitestRuns()[0].names).not.toContain('VERIFICATION_WARNING_FILE');
  expect(vitestRuns()[0].names).not.toContain('VERIFICATION_VERDICT_FILE');
});

test.each([
  ['a final failure', 'failed', true],
  ['a failure without an isolated result', '', false]
])('hands %s to the caller only when it is final', (_, state, written) => {
  managed();
  planVitest([
    { exit: 1, record: modules(PARTIAL) },
    { exit: 1, record: state ? modules({ 'b.test.js': state }) : null }
  ]);
  const file = path.join(home, 'verdict', 'final.json');
  vi.stubEnv('VERIFICATION_VERDICT_FILE', file);
  vi.stubEnv('REPO_OPS_TARGET_SHA', 'c'.repeat(40));

  const result = finalTest();

  expect(result.status, result.stderr).toBe(1);
  expect(
    fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  ).toEqual(
    written
      ? { version: 1, target_sha: 'c'.repeat(40), failed: ['b.test.js'] }
      : null
  );
});

/**
 * @param {Record<string,string>} states
 * @param {Record<string,[string,string][]>} errors - The test and message of
 * each error of a file.
 */
function erring(states, errors) {
  const record = modules(states);
  return {
    ...record,
    modules: record.modules.map((module) => ({
      ...module,
      errors: (errors[path.basename(module.file)] ?? []).map(
        ([test, message]) => ({ test, message })
      )
    }))
  };
}

test.each([
  ['the same error', [['adds', 'expected 1 to be 2']], true],
  [
    'the same error at another time and temporary path',
    [['adds', 'expected 1 to be 2']],
    true,
    ' in /tmp/one/log at 10:00:01',
    ' in /tmp/two/log at 11:30:59'
  ],
  ['another error of the same test', [['adds', 'timed out']], false],
  ['another test of the same file', [['parses', 'expected 1 to be 2']], false],
  [
    'one more failed test',
    [
      ['adds', 'expected 1 to be 2'],
      ['parses', 'broken']
    ],
    false
  ]
])(
  'hands over how the files that failed alone failed in both runs for %s',
  (_, alone, same, full_end = '', alone_end = '') => {
    managed();
    planVitest([
      {
        exit: 1,
        record: erring(
          { ...PARTIAL, 'c.test.js': 'failed' },
          {
            'b.test.js': [['loads', 'only in the full run']],
            'c.test.js': [
              ['adds', 'expected 1 to be 2' + full_end],
              ['cleans up', 'only beside other files']
            ]
          }
        )
      },
      { exit: 0, record: modules({ 'b.test.js': 'passed' }) },
      {
        exit: 1,
        record: erring(
          { 'c.test.js': 'failed' },
          {
            'c.test.js': alone.map(([test, message]) => [
              test,
              message + alone_end
            ])
          }
        )
      }
    ]);
    const file = path.join(home, 'verdict', 'final.json');
    vi.stubEnv('VERIFICATION_VERDICT_FILE', file);

    finalTest();
    const verdict = JSON.parse(fs.readFileSync(file, 'utf8'));

    expect(verdict.failed).toEqual(['c.test.js']);
    expect(verdict.run_failures.alone.files).toEqual([
      {
        file: 'c.test.js',
        error: expect.stringContaining(alone[0].join(': '))
      }
    ]);
    expect(JSON.stringify(verdict)).not.toContain('only ');
    expect(
      verdict.run_failures.full.digest === verdict.run_failures.alone.digest
    ).toBe(same);
  }
);

/** @param {string} route */
function chooseRoute(route) {
  if (route === 'without a host') {
    fs.rmSync(path.join(home, 'bin', 'verification-resources'));
  }
}

describe.each(['under a host lease', 'without a host'])(
  'an ordinary full run %s',
  (route) => {
    test('passes when its only failed file passes alone', () => {
      chooseRoute(route);
      planVitest([
        { exit: 1, record: modules(PARTIAL) },
        { exit: 0, record: modules({ 'b.test.js': 'passed' }) }
      ]);

      const result = finalTest(['--maxWorkers=1', '--reporter=dot']);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(vitestRuns().map(({ args }) => args.slice(0, 5))).toEqual([
        ['run', '--maxWorkers=1', '--reporter=dot', expect.any(String)],
        [
          'run',
          path.join(fs.realpathSync(cwd), 'b.test.js'),
          '--project=node',
          '--maxWorkers=1',
          '--reporter=dot'
        ]
      ]);
      expect(result.stdout).toContain(
        'warning: retried: b.test.js failed in the full run and passed alone\n'
      );
    });

    test('hands a file that also fails alone to the caller as the final failure', () => {
      chooseRoute(route);
      planVitest([
        { exit: 1, record: modules(PARTIAL) },
        { exit: 1, record: modules({ 'b.test.js': 'failed' }) }
      ]);
      const file = path.join(home, 'verdict', 'final.json');
      vi.stubEnv('VERIFICATION_VERDICT_FILE', file);
      vi.stubEnv('REPO_OPS_TARGET_SHA', 'c'.repeat(40));

      const result = finalTest();

      expect(result.status, result.stderr).toBe(1);
      expect(vitestRuns()).toHaveLength(2);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
        version: 1,
        target_sha: 'c'.repeat(40),
        failed: ['b.test.js']
      });
      expect(vitestRuns()[0].names).not.toContain('VERIFICATION_VERDICT_FILE');
    });

    test('keeps the failure of a filtered run without another run', () => {
      chooseRoute(route);
      planVitest([{ exit: 1, record: modules(PARTIAL) }]);
      vi.stubEnv('VERIFICATION_VERDICT_FILE', path.join(home, 'verdict.json'));

      const result = finalTest(['b.test.js']);

      expect(result.status, result.stderr).toBe(1);
      expect(vitestRuns()).toEqual([
        { args: ['run', 'b.test.js'], names: expect.any(Array) }
      ]);
      expect(vitestRuns()[0].names).not.toContain('VERIFICATION_VERDICT_FILE');
      expect(fs.existsSync(path.join(home, 'verdict.json'))).toBe(false);
    });

    test('ends by the signal that ended its suite without another run', () => {
      chooseRoute(route);
      planVitest([{ signal: 'SIGKILL', record: modules(PARTIAL) }]);

      const result = finalTest();

      expect(result.signal, result.stderr).toBe('SIGKILL');
      expect(vitestRuns()).toHaveLength(1);
    });
  }
);

const ADVISORY = 'warning: advisory: guide size — 1234 is not under 1200';

/**
 * @param {string} item
 */
function itemKey(item) {
  return createHash('sha256')
    .update('beads-ui:' + item)
    .digest('hex');
}

test('records the advisories of a passing run for the common runner', () => {
  managed();
  planVitest([
    {
      exit: 0,
      record: modules({ 'a.test.js': 'passed' }, { advisories: [ADVISORY] })
    }
  ]);
  const file = path.join(home, 'warnings', 'items.json');
  vi.stubEnv('VERIFICATION_WARNING_FILE', file);

  const result = finalTest();

  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
    version: 1,
    items: { [itemKey('advisory:guide size')]: 'advisory' }
  });
  expect(result.stdout).toContain(
    'warnings: 1 (retried=0 baseline=0 advisory=1)\n' + ADVISORY + '\n'
  );
});

/** Run the installed Vitest over the test files of this fixture. */
function realVitest() {
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    `#!/bin/sh\nexec "${process.execPath}" "${VITEST}" "$@"\n`
  );
  // Vitest leaves its cache below an existing dependency directory.
  fs.mkdirSync(path.join(cwd, 'node_modules'));
  fs.writeFileSync(
    path.join(cwd, 'vitest.config.mjs'),
    "const alone = process.argv.some((arg) => arg.endsWith('.test.js'));\n" +
      "export default { test: { globals: true, env: { ALONE: alone ? 'yes' : 'no' } } };\n"
  );
}

test('reads the errors of failed tests, hooks and files from a real Vitest suite', () => {
  managed();
  realVitest();
  for (const [name, body] of [
    ['a', "test('runs', () => {});"],
    ['b', "describe('sum', () => test('adds', () => expect(1).toBe(2)));"],
    [
      'c',
      "describe('hook', () => { beforeAll(() => { throw new Error('no fixture'); }); test('runs', () => {}); });"
    ],
    ['d', "throw new Error('no module');"]
  ]) {
    fs.writeFileSync(path.join(cwd, `${name}.test.js`), body + '\n');
  }
  const file = path.join(home, 'verdict', 'final.json');
  vi.stubEnv('VERIFICATION_VERDICT_FILE', file);

  const result = finalTest();
  const { full, alone } = JSON.parse(
    fs.readFileSync(file, 'utf8')
  ).run_failures;

  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(alone.files).toEqual([
    {
      file: 'b.test.js',
      error: expect.stringMatching(/^sum > adds: expected 1 to be 2/)
    },
    { file: 'c.test.js', error: 'hook: no fixture' },
    { file: 'd.test.js', error: 'no module' }
  ]);
  expect(full).toEqual(alone);
}, 20000);

test.each([
  ['an ordinary run', () => {}],
  ['a managed run before handoff', () => managed()],
  ['a managed run of another stage', () => managed({ stage: 'review' })]
])(
  'writes retried files and advisories of a real Vitest suite in one record for %s',
  (_, prepare) => {
    prepare();
    realVitest();
    fs.writeFileSync(
      path.join(cwd, 'a.test.js'),
      `test('runs', () => console.log(${JSON.stringify(ADVISORY)}));\n`
    );
    fs.writeFileSync(
      path.join(cwd, 'b.test.js'),
      "test('runs', () => expect(process.env.ALONE).toBe('yes'));\n"
    );
    const file = path.join(home, 'warnings', 'items.json');
    vi.stubEnv('VERIFICATION_WARNING_FILE', file);

    const result = finalTest();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).items).toEqual({
      [itemKey(':b.test.js')]: 'retried',
      [itemKey('advisory:guide size')]: 'advisory'
    });
    expect(result.stdout).toContain(
      'warnings: 2 (retried=1 baseline=0 advisory=1)\n'
    );
  },
  15000
);

test.each([
  ['settles', 0, 0],
  ['keeps unconfirmed', null, 125]
])(
  '%s a check whose runner lost the exit without rerunning it',
  (_, recorded, exit) => {
    managed();
    fs.writeFileSync(path.join(home, 'lost-exit'), JSON.stringify(recorded));

    const result = finalTest();

    expect(result.status, result.stderr).toBe(exit);
    expect(read('reconcile')).toEqual(['original']);
    expect(read('command').filter((arg) => arg === 'run')).toHaveLength(1);
  }
);

const CHECKOUT = "HOME+'/beads-ui/.worktrees/UI-1'";
const TOOL_CHANGED = "fs.appendFileSync(HOME+'/bin/vitest','// changed\\n');";
const HOST_CHANGED =
  "fs.appendFileSync(HOME+'/bin/verification-resources','\\n// changed\\n');";
const RECHECKED =
  'verification: rerunning in full, tools changed during the run: command';

/**
 * Change the fixture after the host accepted the check, right before its start.
 *
 * @param {string} snippet
 */
function beforeStart(snippet) {
  fs.writeFileSync(path.join(home, 'before-start'), snippet);
}

/**
 * Change the fixture now, with the snippet a run or a start would execute.
 *
 * @param {string} snippet
 */
function changeNow(snippet) {
  execFileSync(process.execPath, [
    '-e',
    "const fs=require('node:fs'),{HOME}=process.env;" + snippet
  ]);
}

/**
 * Have the host answer differently from now on. It never watches a run by
 * itself, so only the check can notice this before a second run.
 *
 * @param {string} name
 * @param {string} change
 */
function hostChanged(name, change) {
  return `const file=HOME+'/${name}.json.status';fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file,'utf8')),${change}}));`;
}

/**
 * Ask for an automatic check on a held landing turn. Such a check runs
 * directly, without sharing its execution.
 *
 * @param {Record<string,unknown>} [overrides]
 */
function automatic(overrides = {}) {
  const target = { candidate: 'a'.repeat(64), base_sha: 'b'.repeat(40) };
  managed({
    ...target,
    obligation: 'automatic',
    turn: {
      ...target,
      version: 1,
      request_id: 'turn',
      owner: 'session',
      fence: 1
    },
    ...overrides
  });
  fs.writeFileSync(
    path.join(home, 'turn.json.status'),
    JSON.stringify({
      ...target,
      version: 1,
      state: 'held',
      ticket: 2,
      fence: 1,
      generation: 1,
      attempts: 0,
      attempt_limit: 1,
      accepted_ms: 1
    })
  );
}

/** @returns {string} */
function capture() {
  const dir = path.join(home, '.local', 'state', 'bdui', 'verification-v1');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.capture'));
  expect(files).toHaveLength(1);
  return fs.readFileSync(path.join(dir, files[0]), 'utf8');
}

test.each([
  ['before the start', true],
  ['during the run', false]
])(
  'accepts a check whose common runner was replaced %s',
  (_, before_its_start) => {
    automatic();
    planVitest([{ exit: 0, run: before_its_start ? '' : HOST_CHANGED }]);
    if (before_its_start) {
      beforeStart(HOST_CHANGED);
    }

    const result = finalTest();

    expect(result.status, result.stderr).toBe(0);
    expect(vitestRuns()).toHaveLength(1);
  }
);

test('passes a check whose tool changed after running it once more in the same start', () => {
  automatic();
  planVitest([{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(0);
  expect(vitestRuns()).toHaveLength(2);
  expect(read('starts')).toEqual(['original']);
  expect(capture()).toBe(`run 0\n${RECHECKED}\nrun 1\n`);
});

test('records how often a check ran and that another tool passed it', () => {
  automatic();
  planVitest([{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }]);

  finalTest();

  expect(exitRecord()).toMatchObject({
    exit: 0,
    runs: 2,
    changed_tools: ['command'],
    admitted_tools: false,
    tool_void: false
  });
});

test.each([
  ['fails', { exit: 3 }, 3],
  ['stops reacting', { run: 'setTimeout(()=>{},15000)' }, 124]
])(
  'reports how the second run of a check %s',
  (_, second, exit) => {
    automatic();
    planVitest([{ exit: 0, run: TOOL_CHANGED }, second]);
    const clock = path.join(home, 'clock.mjs');
    fs.writeFileSync(
      clock,
      'const original=globalThis.setTimeout;globalThis.setTimeout=(fn,ms,...args)=>original(fn,ms===300000?1500:ms,...args);'
    );
    vi.stubEnv('NODE_OPTIONS', '--import=' + pathToFileURL(clock).href);

    const result = finalTest();

    expect(result.status, result.stderr).toBe(exit);
    expect(vitestRuns()).toHaveLength(2);
  },
  15000
);

test('judges the failed files of the second run alone like those of the first', () => {
  automatic();
  planVitest([
    { exit: 0, record: modules({ 'a.test.js': 'passed' }), run: TOOL_CHANGED },
    { exit: 1, record: modules(PARTIAL) },
    { exit: 0, record: modules({ 'b.test.js': 'passed' }) }
  ]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(0);
  expect(exitRecord()).toMatchObject({
    runs: 2,
    rerun: { retried: ['b.test.js'] }
  });
});

test('ends unconfirmed without a third run when the tool changes again', () => {
  automatic();
  planVitest([
    { exit: 0, run: TOOL_CHANGED },
    { exit: 0, run: TOOL_CHANGED },
    { exit: 0 }
  ]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(125);
  expect(vitestRuns()).toHaveLength(2);
});

test.each([
  ['whose owner limited its attempts', { attempt_limit: 1 }, ''],
  ['asked for by hand', { obligation: 'manual' }, ''],
  ['asked for independently', { obligation: 'independent' }, ''],
  [
    'that left a process running',
    {},
    "require('node:child_process').spawn('sleep',['5'],{stdio:'ignore'}).unref();"
  ],
  [
    'that was cancelled after its run',
    {},
    hostChanged('original', 'cancelled:true')
  ],
  ['that lost its landing turn', {}, hostChanged('turn', 'fence:2')],
  [
    'that ran past its deadline',
    {},
    hostChanged('original', 'deadline_ms:Date.now()-1')
  ]
])(
  'does not run a check %s again after its tool changed',
  (_, overrides, change) => {
    automatic(overrides);
    planVitest([{ exit: 0, run: TOOL_CHANGED + change }, { exit: 0 }]);

    const result = finalTest();

    expect([124, 125]).toContain(result.status);
    expect(vitestRuns()).toHaveLength(1);
  }
);

test('does not run a check again after its owner process ended', () => {
  const owner = spawn('sleep', ['60'], { stdio: 'ignore' });
  onTestFinished(() => {
    owner.kill('SIGKILL');
  });
  automatic({ owner_pid: owner.pid });
  planVitest([
    {
      exit: 0,
      run:
        TOOL_CHANGED +
        `process.kill(${owner.pid},'SIGKILL');require('node:child_process').execSync('while ps -o stat= -p ${owner.pid} | grep -qv Z; do sleep 0.05; done');`
    },
    { exit: 0 }
  ]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(125);
  expect(vitestRuns()).toHaveLength(1);
});

// The launcher copies the output of a run after the run wrote it.
const CAPTURE = `const dir=HOME+'/.local/state/bdui/verification-v1',file=dir+'/'+fs.readdirSync(dir).find((name)=>name.endsWith('.capture'));while(!fs.statSync(file).size)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);`;

test.each([
  ['deleted', 'fs.unlinkSync(file);'],
  ['cut short', 'fs.truncateSync(file,1);']
])('does not run a check again after its output was %s', (_, change) => {
  automatic();
  planVitest([{ exit: 0, run: TOOL_CHANGED + CAPTURE + change }, { exit: 0 }]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(125);
  expect(vitestRuns()).toHaveLength(1);
});

/**
 * Change the fixture once a check has confirmed that it may run again, and
 * before that second run starts.
 *
 * @param {string} snippet
 */
function betweenRuns(snippet) {
  fs.writeFileSync(path.join(home, 'between-runs'), snippet);
}

test('does not run a check again after its candidate changed between the runs', () => {
  automatic();
  planVitest([{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }]);
  betweenRuns(`fs.writeFileSync(${CHECKOUT}+'/extra.js','two');`);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(125);
  expect(vitestRuns()).toHaveLength(1);
  expect(exitRecord()).toMatchObject({ content_kept: false, tool_void: false });
});

test('judges the second run by the tool it started with', () => {
  automatic();
  planVitest([{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }]);
  betweenRuns(TOOL_CHANGED);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(0);
  expect(vitestRuns()).toHaveLength(2);
});

/** Record the Worker session that owns the check of this fixture. */
function ownedByWorker() {
  vi.stubEnv('XDG_STATE_HOME', path.join(home, 'state'));
  vi.stubEnv('BD_BIN', undefined);
  const root_dir = path.join(home, 'beads-ui');
  const control = path.join(
    hubAttemptDirectory(root_dir, 'worker'),
    'control.json'
  );
  fs.mkdirSync(path.dirname(control), { recursive: true });
  fs.writeFileSync(
    control,
    JSON.stringify({
      version: 1,
      root_dir,
      worktree: fs.realpathSync(cwd),
      bead_id: 'UI-1',
      attempt_id: 'worker',
      claim_actor: 'worker',
      decision_ref: 'decision',
      slot: 'slot',
      phase: 'work',
      active: true,
      authorized: true,
      owner_verified: true
    }),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(home, 'bin', 'bd'),
    `#!/bin/sh\necho '[{"id":"UI-1","status":"in_progress","assignee":"worker"}]'\n`,
    { mode: 0o755 }
  );
  vi.stubEnv('BDUI_SESSION_CONTROL', control);
  automatic({ bead_id: 'UI-1', attempt_id: 'worker' });
  return `const control=${JSON.stringify(control)};fs.writeFileSync(control,JSON.stringify({...JSON.parse(fs.readFileSync(control,'utf8')),active:false}));`;
}

test.each([
  ['runs a check again while its Worker still owns it', false, 0, 2],
  ['does not run a check again after its Worker lost it', true, 125, 1]
])('%s', (_, lost, exit, runs) => {
  const lose = ownedByWorker();
  planVitest([
    { exit: 0, run: TOOL_CHANGED + (lost ? lose : '') },
    { exit: 0 }
  ]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(exit);
  expect(vitestRuns()).toHaveLength(runs);
});

test('runs a check once with the tool that changed before its start', () => {
  automatic();
  planVitest([{ exit: 0 }, { exit: 0 }]);
  beforeStart(TOOL_CHANGED);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(0);
  expect(vitestRuns()).toHaveLength(1);
});

test.each([
  ['attempt', () => vi.stubEnv('BDUI_ATTEMPT_ID', 'next')],
  ['tool', () => changeNow(TOOL_CHANGED)]
])('reads the passed result again after the %s changed', (_, change) => {
  automatic();
  planVitest([{ exit: 0 }, { exit: 0 }]);
  const first = finalTest();
  change();

  const again = finalTest();

  expect([first.status, again.status], again.stderr).toEqual([0, 0]);
  expect(vitestRuns()).toHaveLength(1);
});

test('does not run a shared check again for a consumer cancelled during its owner lookup', () => {
  ownedByWorker();
  // Without its landing turn the check shares its execution.
  automatic({ bead_id: 'UI-1', attempt_id: 'worker', turn: undefined });
  const lookup = path.join(home, 'lookup.cjs');
  fs.writeFileSync(
    lookup,
    "const fs=require('node:fs'),{HOME}=process.env;if(fs.existsSync(HOME+'/looking')){" +
      hostChanged('original', "state:'cancelled'") +
      '}'
  );
  fs.writeFileSync(
    path.join(home, 'bin', 'bd'),
    `#!/bin/sh\n"${process.execPath}" "${lookup}"\necho '[{"id":"UI-1","status":"in_progress","assignee":"worker"}]'\n`
  );
  // A second consumer with a limit of its own keeps the execution alive.
  const limited = {
    version: 1,
    request_id: 'limited',
    owner: 'session',
    obligation: 'automatic',
    attempt_limit: 1
  };
  fs.writeFileSync(
    path.join(home, 'limited.json.status'),
    JSON.stringify({
      version: 1,
      state: 'waiting',
      ticket: 3,
      generation: 1,
      attempts: 0,
      attempt_limit: 1,
      accepted_ms: 1,
      candidate: 'a'.repeat(64)
    })
  );
  const name = createHash('sha256').update('"limited"').digest('hex');
  planVitest([
    {
      exit: 0,
      run:
        TOOL_CHANGED +
        `const dir=HOME+'/.local/state/bdui/verification-v1/',consumers=dir+fs.readdirSync(dir).find((name)=>name.endsWith('.consumers'));fs.writeFileSync(consumers+'/${name}',${JSON.stringify(JSON.stringify(limited))},{mode:0o600});fs.writeFileSync(HOME+'/looking','');`
    },
    { exit: 0 }
  ]);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(125);
  expect(vitestRuns()).toHaveLength(1);
});

/** Leave the fixture's own Vitest as the only one a check can find. */
function onlyFixtureTool() {
  const bin = path.join(home, 'bin');
  vi.stubEnv(
    'PATH',
    String(process.env.PATH)
      .split(path.delimiter)
      .filter((dir) => dir === bin || !fs.existsSync(path.join(dir, 'vitest')))
      .join(path.delimiter)
  );
}

const TOOL_REMOVED = "fs.unlinkSync(HOME+'/bin/vitest');";

test.each([
  ['direct request', () => automatic(), ''],
  ['shared request', () => managed({ obligation: 'automatic' }), ''],
  [
    'linked request that had not read it yet',
    () => managed({ obligation: 'automatic' }),
    hostChanged('original', "state:'waiting',reason:null")
  ]
])(
  'reads the passed result of a %s again after its tool was removed',
  (_, prepare, change) => {
    onlyFixtureTool();
    prepare();
    planVitest([{ exit: 0 }, { exit: 0 }]);
    const first = finalTest();
    changeNow(TOOL_REMOVED + change);

    const again = finalTest();

    expect([first.status, again.status], again.stderr).toEqual([0, 0]);
    expect(vitestRuns()).toHaveLength(1);
  }
);

test('does not ask the host for a new check whose tool is missing', () => {
  onlyFixtureTool();
  automatic();
  changeNow(TOOL_REMOVED);

  const result = finalTest();

  expect(result.status, result.stderr).toBe(125);
  expect(fs.existsSync(path.join(home, 'original.json.status'))).toBe(false);
});

test('keeps a returned check paused while its tool is missing', () => {
  onlyFixtureTool();
  automatic();
  planVitest([{ exit: 0 }, { exit: 0 }]);
  finalTest();
  changeNow(
    TOOL_REMOVED +
      hostChanged(
        'original',
        "state:'paused',reason:'approval',attempts:0,voided:[{generation:1}]"
      )
  );

  const again = finalTest();

  expect(again.status, again.stderr).toBe(125);
  expect(JSON.parse(read('original.json.status')[0])).toMatchObject({
    state: 'paused',
    attempts: 0
  });
});

/** Let a check run the common runner without being able to read its program. */
function unreadableHost() {
  const hook = path.join(home, 'unreadable.mjs');
  fs.writeFileSync(
    hook,
    `import fs from 'node:fs';
const read = fs.readFileSync;
if (process.argv[1]?.endsWith('/run-verification.js')) {
  fs.readFileSync = (file, ...options) => {
    if (String(file).endsWith('/bin/verification-resources')) {
      throw new Error('unreadable');
    }
    return read(file, ...options);
  };
}
`
  );
  vi.stubEnv('NODE_OPTIONS', '--import=' + pathToFileURL(hook).href);
}

test('runs each request itself while the common runner cannot be read', () => {
  managed({ obligation: 'automatic' });
  planVitest([{ exit: 0 }, { exit: 0 }]);
  unreadableHost();
  const first = finalTest();
  managed({ obligation: 'automatic', request_id: 'second' });

  const second = finalTest();

  expect([first.status, second.status], second.stderr).toEqual([0, 0]);
  expect(vitestRuns()).toHaveLength(2);
});

test('reads the passed result of a shared request again while the common runner cannot be read', () => {
  managed({ obligation: 'automatic' });
  planVitest([{ exit: 0 }, { exit: 0 }]);
  const first = finalTest();
  unreadableHost();

  const again = finalTest();

  expect([first.status, again.status], again.stderr).toEqual([0, 0]);
  expect(vitestRuns()).toHaveLength(1);
});

/** Give the fixture a commit, a source file and an installed dependency. */
function candidateCheckout() {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  fs.writeFileSync(path.join(cwd, 'extra.js'), 'one', { mode: 0o600 });
  fs.mkdirSync(path.join(cwd, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'node_modules', 'dep', 'index.js'), 'one');
  execFileSync('git', ['init', '-q'], { cwd });
  changeNow(COMMITTED);
}

const COMMITTED = `require('node:child_process').execFileSync('git',['-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','next'],{cwd:${CHECKOUT}});`;

describe.each([
  ['its source', `fs.writeFileSync(${CHECKOUT}+'/extra.js','two');`],
  ['a file mode', `fs.chmodSync(${CHECKOUT}+'/extra.js',0o700);`],
  [
    'a dependency',
    `fs.writeFileSync(${CHECKOUT}+'/node_modules/dep/index.js','two');`
  ],
  ['its commit', COMMITTED]
])('a check whose candidate changed %s', (_, content) => {
  describe.each([
    ['alone', ''],
    ['together with its tool', TOOL_CHANGED]
  ])('%s', (_, tool) => {
    test('never starts when that happened before its start', () => {
      automatic();
      candidateCheckout();
      planVitest([{ exit: 0 }]);
      beforeStart(content + tool);

      const result = finalTest();

      expect(result.status, result.stderr).toBe(125);
      expect(vitestRuns()).toEqual([]);
    });

    test('ends unconfirmed without another run when that happened during its run', () => {
      automatic();
      candidateCheckout();
      planVitest([{ exit: 0, run: content + tool }, { exit: 0 }]);

      const result = finalTest();

      expect(result.status, result.stderr).toBe(125);
      expect(vitestRuns()).toHaveLength(1);
    });

    test('loses its passed result when that happened after its end', () => {
      automatic();
      candidateCheckout();
      planVitest([{ exit: 0 }, { exit: 0 }]);
      const passed = finalTest();
      changeNow(content + tool);

      const again = finalTest();

      expect([passed.status, again.status]).toEqual([0, 125]);
      expect(vitestRuns()).toHaveLength(1);
    });
  });
});

test.each([
  ['full', ['run'], ''],
  ['short', ['run', 'one.test.js'], '/test']
])('binds the original operation only to a %s test', (scope, args, suffix) => {
  const repo = path.join(home, 'beads-ui');
  vi.stubEnv('VERIFICATION_REPO_ROOT', repo);
  vi.stubEnv('REPO_OPS_TARGET_BASE', 'main');
  vi.stubEnv('REPO_OPS_TARGET_SHA', 'a'.repeat(40));
  vi.stubEnv('VERIFICATION_RUN_ID', 'attempt');
  vi.stubEnv('VERIFICATION_REQUEST_ID', 'request');
  vi.stubEnv('VERIFICATION_ATTEMPT_ID', 'attempt');

  runTest(args);
  const lease = read('lease');

  expect(lease[lease.indexOf('--scope') + 1]).toBe(scope);
  expect(lease[lease.indexOf('--request-id') + 1]).toBe('request' + suffix);
  expect(lease[lease.indexOf('--run-id') + 1]).toBe('attempt' + suffix);
  expect(lease.includes('--repo-root')).toBe(!suffix);
  if (!suffix) {
    expect(lease[lease.indexOf('--repo-root') + 1]).toBe(repo);
    expect(lease[lease.indexOf('--attempt-id') + 1]).toBe('attempt');
  }
});

test('advertises only the protocols this entry point implements', () => {
  const probe = spawnSync(process.execPath, [RUNNER, 'capabilities', '--json']);

  expect(JSON.parse(probe.stdout.toString())).toEqual({
    queue_version: 1,
    features: [
      'run',
      'result',
      'turn',
      'pre-handoff',
      'priority-v1',
      'worker-progress-v1',
      'session-progress-v1',
      'warning-items-v1',
      'attempt-refund-v1',
      'turn-result-v1',
      'issue-seats-v1',
      'repo-operation-v1'
    ]
  });
});
