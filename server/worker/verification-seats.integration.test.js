import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { processGroupAlive } from './process-controller.js';
import { createVerificationQueue, digest } from './verification-queue.js';

const INSTALLED = fs.realpathSync(
  path.join(os.homedir(), 'bin', 'verification-resources')
);
const RUNNER = path.resolve(
  import.meta.dirname,
  '../../scripts/run-verification.js'
);
const VITEST = path.resolve(
  import.meta.dirname,
  '../../node_modules/vitest/vitest.mjs'
);
const TSC = path.resolve(
  import.meta.dirname,
  '../../node_modules/typescript/bin/tsc'
);
const WAIT = { timeout: 15000, interval: 50 };

/**
 * Keep file starts observable independently of Vitest and the host.
 *
 * @param {number} count
 */
function fixture(count) {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-seats-'))
  );
  const repo = path.join(home, 'beads-ui');
  const bin = path.join(home, 'bin');
  const state = path.join(home, '.local/state/verification-resources/v1');
  const host = createVerificationQueue(home);
  const env = {
    HOME: home,
    PATH: bin + path.delimiter + process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    PYTHONDONTWRITEBYTECODE: '1'
  };
  /** @type {Promise<number | null>[]} */
  const children = [];
  /** @param {string} name */
  const touch = (name) => fs.writeFileSync(path.join(home, name), '');
  onTestFinished(async () => {
    touch('all');
    touch('release-tsc');
    await Promise.all(children);
    removeTempDir(home);
  });
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
  fs.symlinkSync(INSTALLED, host.path);
  execFileSync(INSTALLED, ['simulate', '--mode', 'shared', '--json'], { env });
  fs.writeFileSync(
    path.join(bin, 'vitest'),
    '#!/bin/sh\nexec "' + process.execPath + '" "' + VITEST + '" "$@"\n',
    { mode: 0o700 }
  );
  fs.writeFileSync(
    path.join(bin, 'tsc'),
    '#!/bin/sh\necho "$VERIFICATION_GRANTED" > "$HOME/tsc"\nwhile [ ! -f "$HOME/release-tsc" ]; do sleep 0.05; done\nexec "' +
      process.execPath +
      '" "' +
      TSC +
      '" "$@"\n',
    { mode: 0o700 }
  );
  fs.writeFileSync(
    path.join(repo, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { skipLibCheck: true },
      files: ['check.ts']
    })
  );
  fs.writeFileSync(path.join(repo, 'check.ts'), 'const value: number = 1;\n');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      scripts: {
        test: 'node "' + RUNNER + '" test vitest run',
        tsc: 'node "' + RUNNER + '" typecheck tsc -p tsconfig.json --noEmit'
      }
    })
  );
  fs.writeFileSync(
    path.join(repo, 'vitest.config.mjs'),
    "export default {test:{projects:['node','jsdom'].map(name=>({test:{name, environment:name, globals:true,include:[name+'*.test.js']}}))}};"
  );
  const names = Array.from(
    { length: count },
    (_, i) => (i % 2 ? 'jsdom' : 'node') + i + '.test.js'
  );
  for (const name of names) {
    fs.writeFileSync(
      path.join(repo, name),
      [
        "import fs from 'node:fs';",
        "import {setTimeout as wait} from 'node:timers/promises';",
        'const name=' + JSON.stringify(name) + ", home=process.env.HOME+'/';",
        "const log=event=>fs.appendFileSync(home+'events',JSON.stringify({name,event,at:Date.now(),pid:process.pid})+'\\n');",
        "test('checks '+name,async()=>{",
        "log('start');",
        "expect(typeof document==='object').toBe(name.startsWith('jsdom'));",
        'expect(process.env.VERIFICATION_SEATS).toBeUndefined();',
        "while(!fs.existsSync(home+'all')&&!fs.existsSync(home+name)) await wait(25);",
        "log('end');",
        "expect(fs.existsSync(home+'fail-'+name)).toBe(false);",
        '},40000);'
      ].join('\n')
    );
  }
  /** @param {string} id
   * @param {string} kind
   * @param {boolean} [shared]
   */
  function request(id, kind, shared = false) {
    const data = {
      version: 1,
      route: 'check',
      workspace: 'beads-ui',
      owner: 'owner-' + id,
      owner_pid: process.pid,
      request_id: id,
      worktree: repo,
      kind,
      scope: 'full',
      stage: shared ? 'pre-handoff' : 'related',
      candidate: 'd'.repeat(40),
      bead_id: 'UI-' + id,
      attempt_id: 'attempt-' + id,
      obligation: shared ? 'automatic' : 'independent'
    };
    const file = path.join(home, id + '.json');
    fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    return { data, file };
  }
  /**
   * @param {string[]} args
   * @param {ReturnType<typeof request>} [check]
   */
  function launch(args, check) {
    const child = spawn('npm', args, {
      cwd: repo,
      env: {
        ...env,
        ...(check
          ? { VERIFICATION_QUEUE_FILE: check.file }
          : { VERIFICATION_BEAD_ID: 'UI-A', VERIFICATION_ATTEMPT_ID: 'a' })
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', (bytes) => {
      log += bytes;
    });
    child.stderr.on('data', (bytes) => {
      log += bytes;
    });
    const exit = new Promise(
      /** @param {(code:number|null)=>void} resolve */ (resolve) =>
        child.once('close', resolve)
    );
    children.push(exit);
    return { exit, log: () => log };
  }
  /** @param {string} [event]
   * @returns {{name:string,event:string,pid:number,at:number}[]}
   */
  function events(event) {
    const file = path.join(home, 'events');
    return fs.existsSync(file)
      ? fs
          .readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((row) => !event || row.event === event)
      : [];
  }
  /** @returns {any[]} */
  function rows() {
    return Object.values(
      JSON.parse(fs.readFileSync(path.join(state, 'queue.json'), 'utf8')).rows
    );
  }
  function recover() {
    const history = Array.from({ length: 6 }, (_, i) => ({
      instance_id: 'recovered',
      seq: i + 1,
      at_ms: Date.now() - (5 - i) * 5000,
      memory_pressure: 'normal',
      cpu_idle_pct: 80,
      loop_delay_ms: 1
    }));
    fs.writeFileSync(
      path.join(state, 'pressure.json'),
      JSON.stringify({ version: 1, cores: 10, ...history[5], history }),
      { mode: 0o600 }
    );
  }
  return {
    home,
    repo,
    host,
    names,
    touch,
    request,
    launch,
    events,
    rows,
    recover
  };
}

test('yields the next finished file to another issue and fills six seats again in the same two projects', async () => {
  const { home, names, launch, touch, request, rows, events, recover } =
    fixture(9);
  const a = launch(['test', '--', '--maxWorkers=6', '--reporter=verbose']);
  await vi.waitFor(
    () => expect(events('start'), a.log()).toHaveLength(6),
    WAIT
  );
  const b = launch(['run', 'tsc'], request('B', 'typecheck'));
  await vi.waitFor(
    () =>
      expect(
        rows().some((row) => row.count === 0),
        b.log()
      ).toBe(true),
    WAIT
  );

  touch(events('start')[0].name);
  await vi.waitFor(
    () =>
      expect(fs.existsSync(path.join(home, 'tsc')), a.log() + b.log()).toBe(
        true
      ),
    WAIT
  );
  expect(
    rows()
      .map((row) => row.count)
      .sort()
  ).toEqual([1, 5]);
  expect(events('start')).toHaveLength(6);
  expect(events('end')).toHaveLength(1);
  expect(events('end')[0].at).toBeLessThanOrEqual(
    Math.ceil(fs.statSync(path.join(home, 'tsc')).mtimeMs)
  );
  touch('release-tsc');
  expect(await b.exit, b.log()).toBe(0);
  const released = Date.now();
  recover();
  await vi.waitFor(
    () => expect(events('start'), a.log()).toHaveLength(7),
    WAIT
  );
  expect(rows().map((row) => row.count)).toEqual([6]);
  expect(events('start')[6].at).toBeGreaterThanOrEqual(released);
  touch('all');

  expect(await a.exit, a.log()).toBe(0);
  for (const event of ['start', 'end']) {
    expect(
      events(event)
        .map((row) => row.name)
        .sort()
    ).toEqual([...names].sort());
  }
  expect(new Set(events('start').map((row) => row.pid)).size).toBe(
    names.length
  );
  let active = 0;
  for (const row of events()) {
    active += row.event === 'start' ? 1 : -1;
    expect(active).toBeLessThanOrEqual(6);
  }
  expect(a.log()).toContain('checks jsdom1.test.js');
}, 45000);

test('finishes a typecheck declared full alongside a two-seat full npm test', async () => {
  const { home, host, launch, request, touch, events } = fixture(3);
  const a = launch(['test', '--', '--max-workers', '2']);
  await vi.waitFor(
    () => expect(events('start'), a.log()).toHaveLength(2),
    WAIT
  );
  const check = request('B', 'typecheck');
  touch('release-tsc');

  const b = launch(['run', 'tsc'], check);

  expect(await b.exit, b.log()).toBe(0);
  expect(fs.readFileSync(path.join(home, 'tsc'), 'utf8').trim()).toBe('1');
  expect(await host.call('status', check.data)).toMatchObject({
    scope: 'full',
    effective_scope: 'short',
    attempts: 1
  });
  expect(events('end')).toHaveLength(0);
  expect(events('start')).toHaveLength(2);
  touch('all');
  expect(await a.exit, a.log()).toBe(0);
}, 30000);

test('keeps the project and file filter and the original failure', async () => {
  const { launch, touch, events } = fixture(4);
  touch('all');
  touch('fail-jsdom1.test.js');

  const run = launch([
    'test',
    '--',
    '--project',
    'jsdom',
    'jsdom1.test.js',
    '--maxWorkers=2',
    '--reporter=dot'
  ]);

  expect(await run.exit, run.log()).toBe(1);
  expect(events('start').map((row) => row.name)).toEqual(['jsdom1.test.js']);
}, 20000);

test('keeps one allocation until the last shared consumer cancels', async () => {
  const { host, launch, request, events, rows, touch } = fixture(4);
  const first = request('one', 'test', true);
  const second = request('two', 'test', true);
  const args = ['test', '--', '--maxWorkers=2', '--reporter=dot'];
  const a = launch(args, first);
  await vi.waitFor(
    () => expect(events('start'), a.log()).toHaveLength(2),
    WAIT
  );
  const b = launch(args, second);
  await vi.waitFor(
    () =>
      expect(
        fs.existsSync(path.join(host.directory, digest('two') + '.link')),
        b.log()
      ).toBe(true),
    WAIT
  );

  await host.call('cancel', first.data);
  expect(rows()).toHaveLength(1);
  const [shared] = rows();
  expect(shared.allocation.running).toHaveLength(2);
  expect(processGroupAlive(shared.pgid)).toBe(true);
  await host.call('cancel', second.data);

  expect(await a.exit, a.log()).toBe(125);
  expect(await b.exit, b.log()).toBe(125);
  await vi.waitFor(
    () => expect(processGroupAlive(shared.pgid)).toBe(false),
    WAIT
  );
  expect(events('start')).toHaveLength(2);
  // The host can still see an exiting fork on release. The next admission
  // checks the group and removes its claim under the queue lock.
  touch('release-tsc');
  const next = launch(['run', 'tsc']);
  expect(await next.exit, next.log()).toBe(0);
  expect(rows()).toHaveLength(0);
}, 40000);

test('ends without an exit record when allocation answers disappear after the first starts', async () => {
  const { home, host, launch, request, events, touch } = fixture(4);
  fs.unlinkSync(host.path);
  fs.writeFileSync(
    host.path,
    '#!/bin/sh\nif [ "$1" = allocation ]; then\n  if [ -f "$HOME/reported" ]; then cat >/dev/null; exit 1; fi\n  touch "$HOME/reported"\nfi\nexec "' +
      INSTALLED +
      '" "$@"\n',
    { mode: 0o700 }
  );
  const run = launch(['test', '--', '--maxWorkers=2'], request('lost', 'test'));
  await vi.waitFor(
    () => expect(events('start'), run.log()).toHaveLength(2),
    WAIT
  );

  touch('all');

  expect(await run.exit, run.log()).toBe(125);
  expect(events('end')).toHaveLength(2);
  expect(fs.existsSync(path.join(home, 'reported'))).toBe(true);
  expect(
    fs.readdirSync(host.directory).some((name) => name.endsWith('.exit'))
  ).toBe(false);
}, 40000);

test('runs a nested Vitest with its inherited grant after its first report is refused', async () => {
  const { home, host, repo, launch, touch, events } = fixture(2);
  fs.unlinkSync(host.path);
  fs.writeFileSync(
    host.path,
    '#!/bin/sh\nif [ "$1" = allocation ]; then echo "$PPID" >> "$HOME/reporters"; fi\nexec "' +
      INSTALLED +
      '" "$@"\n',
    { mode: 0o700 }
  );
  fs.writeFileSync(
    path.join(repo, 'node-outer.test.js'),
    "import {execFileSync} from 'node:child_process'; test('nests',()=>execFileSync('npm',['test','--','node0.test.js','--maxWorkers=2']),15000);"
  );
  touch('all');

  const run = launch(['test', '--', 'node-outer.test.js', '--maxWorkers=2']);

  expect(await run.exit, run.log()).toBe(0);
  expect(events('end').map((row) => row.name)).toEqual(['node0.test.js']);
  const reporters = fs
    .readFileSync(path.join(home, 'reporters'), 'utf8')
    .trim()
    .split('\n');
  expect(new Set(reporters).size).toBe(2);
  expect(reporters.filter((pid) => pid !== reporters[0])).toHaveLength(2);
}, 25000);
