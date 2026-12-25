/**
 * One-shot deployment check for dotfiles-3j7gm. Only read declarations from
 * the real repositories. Every executable workload below belongs to a fresh HOME.
 *
 * @typedef {{workspace:string,integration:'direct'|'wrapped'|'none'}} Target
 * @typedef {{name:string,workspace:string,origin:string,priority:string,start:number|null,end:number|null,exit:number|null}} Observation
 * @typedef {{scenario:string,runs:Observation[],peak:number,seats:number[],remaining:number}} Summary
 */
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { getConfig } from '../config.js';
import { discoverWorkspaces } from '../workspace-discovery.js';
import { visibleWorkspaceRoots } from './foreign-blocker-status.js';
import { processGroupAlive } from './process-controller.js';
import { createRepoOperationRunner } from './repo-operation-runner.js';
import { resolveRepoOps } from './repo-ops-resolver.js';
import { queueFilePath, visibleWorkspacesFilePath } from './state-paths.js';
import {
  integratedVerification,
  saveManualVerification
} from './verification-operations.js';
import {
  createVerificationQueue,
  digest,
  privateRecord,
  savePrivate
} from './verification-queue.js';

const runFile = promisify(execFile);
const ENTRY = path.resolve(
  import.meta.dirname,
  '../../scripts/run-verification.js'
);
const VITEST = path.resolve(
  import.meta.dirname,
  '../../node_modules/vitest/vitest.mjs'
);
const HOME = os.homedir();
const HOST = path.join(HOME, 'bin/verification-resources');
const STATE = path.join(HOME, '.local/state/verification-resources/v1');
const LIMIT = 550000;

/** @param {unknown} value
 * @param {string} message
 * @returns {asserts value}
 */
function check(value, message) {
  if (!value) {
    throw new Error(message);
  }
}

/** @param {string} cwd
 * @param {...string} args
 */
function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['--no-optional-locks', '--no-replace-objects', ...args],
    {
      cwd,
      timeout: 10000,
      encoding: 'utf8',
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }
    }
  ).trim();
}

/** @param {string} repo
 * @returns {Promise<Target>}
 */
async function inspectTarget(repo) {
  const sha = git(repo, 'rev-parse', 'HEAD');
  const declaration = await resolveRepoOps({
    repo,
    sha,
    async gitRun(args, { cwd }) {
      const result = spawnSync(
        'git',
        ['--no-optional-locks', '--no-replace-objects', ...args],
        {
          cwd,
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }
        }
      );
      return {
        code: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr
      };
    }
  });
  check(!declaration.code, path.basename(repo) + ' declaration unreadable');
  return {
    workspace: path.basename(repo),
    integration: !declaration.verify
      ? 'none'
      : (await integratedVerification(repo, sha))
        ? 'direct'
        : 'wrapped'
  };
}

async function installed() {
  const sha = process.env.REPO_OPS_TARGET_SHA;
  const cwd = fs.realpathSync(process.cwd());
  check(
    sha &&
      /^[0-9a-f]{40}$/.test(sha) &&
      git(cwd, 'rev-parse', 'HEAD') === sha &&
      fs.realpathSync(String(process.env.REPO_OPS_REPO_ROOT)) === cwd,
    'Worker target mismatch'
  );
  const capabilities = JSON.parse(
    execFileSync(HOST, ['capabilities', '--json'], {
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    })
  );
  const local = JSON.parse(
    execFileSync(process.execPath, [ENTRY, 'capabilities', '--json'], {
      encoding: 'utf8',
      timeout: 10000
    })
  );
  for (const version of [capabilities, local]) {
    check(
      version.queue_version === 1 &&
        ['repo-operation-v1', 'issue-seats-v1', 'priority-v1'].every(
          (feature) => version.features.includes(feature)
        ),
      'verification features missing'
    );
  }
  const hidden_file = visibleWorkspacesFilePath();
  const hidden = fs.existsSync(hidden_file)
    ? JSON.parse(fs.readFileSync(hidden_file, 'utf8')).hidden
    : [];
  check(
    Array.isArray(hidden) && hidden.every((item) => typeof item === 'string'),
    'unconfirmed visibility'
  );
  const workspaces = discoverWorkspaces(getConfig());
  const roots = visibleWorkspaceRoots({
    listWorkspaces: () => workspaces,
    listHidden: () => hidden
  }).map((root) => fs.realpathSync(root));
  check(roots.length, 'no active repositories');
  const hermes = roots.find((root) => path.basename(root) === 'hermes-ops');
  check(hermes, 'hermes-ops missing');
  const common = fs.realpathSync(
    git(hermes, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  );
  const revision = fs
    .readFileSync(
      path.join(
        path.dirname(common),
        '.worktrees/.repo-ops-deploy.last-success'
      ),
      'utf8'
    )
    .trim();
  check(/^[0-9a-f]{40}$/.test(revision), 'Hermes deployment missing');
  const script = git(hermes, 'show', revision + ':repo-ops/script/verify');
  check(
    script.includes('--scope') &&
      script.includes('allocation') &&
      script.includes('verification-resources'),
    'Hermes verification features missing'
  );
  const effect = execFileSync(
    path.join(cwd, 'repo-ops/script/deploy'),
    ['--effect'],
    { encoding: 'utf8', timeout: 35000 }
  );
  const runtime = JSON.parse(effect.split('\n')[0]);
  check(
    runtime.source === 'runtime_health' && runtime.commit === sha,
    'Worker runtime mismatch'
  );
  const targets = await Promise.all(roots.map(inspectTarget));
  return {
    versions: { host: capabilities.features, hermes: revision, worker: sha },
    targets
  };
}

/**
 * Each child has a different policy, ledger, worktrees, and process tree.
 *
 * @param {string[]} scenarios
 * @param {Target[]} [targets]
 * @param {number} [until]
 * @returns {Promise<Summary[]>}
 */
export async function rehearse(
  scenarios,
  targets = [],
  until = Date.now() + LIMIT
) {
  const installed_host = fs.realpathSync(HOST);
  const results = await Promise.allSettled(
    scenarios.map(async (scenario) => {
      const home = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'repo-verification-'))
      );
      try {
        const bin = path.join(home, 'bin');
        fs.mkdirSync(bin);
        fs.symlinkSync(
          installed_host,
          path.join(bin, 'verification-resources')
        );
        fs.writeFileSync(
          path.join(bin, 'vitest'),
          '#!/bin/sh\nexec "$NODE_BIN" "$VITEST_BIN" "$@"\n',
          { mode: 0o700 }
        );
        const env = {
          HOME: home,
          TMPDIR: home,
          PATH: bin + path.delimiter + process.env.PATH,
          NODE_BIN: process.execPath,
          VITEST_BIN: VITEST,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
          PYTHONDONTWRITEBYTECODE: '1',
          GIT_ALLOW_PROTOCOL: 'file'
        };
        const left = until - Date.now();
        check(left > 15000, 'rollout deadline');
        const { stdout } = await runFile(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            'import {exercise} from ' +
              JSON.stringify(import.meta.url) +
              '; console.log(JSON.stringify(await exercise(...JSON.parse(process.argv[1]))))',
            JSON.stringify([scenario, targets, until - 12000])
          ],
          { cwd: home, env, timeout: left, killSignal: 'SIGKILL' }
        );
        return /** @type {Summary} */ (JSON.parse(stdout));
      } catch (error) {
        throw new Error(
          scenario +
            ' ' +
            (error instanceof Error ? error.message : 'unconfirmed')
        );
      } finally {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      }
    })
  );
  const failures = results.flatMap((row) =>
    row.status === 'rejected' ? [row.reason.message] : []
  );
  check(!failures.length, failures.join('\n'));
  return results.flatMap((row) =>
    row.status === 'fulfilled' ? [row.value] : []
  );
}

export async function rollout() {
  const until = Date.now() + LIMIT;
  const { versions, targets } = await installed();
  const evidence = await rehearse(
    ['targets', 'order', 'seats', 'priority', 'outage', 'nested'],
    targets,
    until
  );
  check(Date.now() <= until, 'rollout deadline exceeded');
  console.log(JSON.stringify({ versions, targets, evidence }));
  return true;
}

/** @param {string} name */
function touch(name) {
  fs.writeFileSync(path.join(HOME, name), '');
}

/** @param {string} name */
function read(name) {
  const file = path.join(HOME, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/** @param {string} text */
function hash(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** @param {Target} target
 * @param {number} [index]
 * @param {number} [files]
 */
async function fixture(target, index = 0, files = 1) {
  const { workspace, integration } = target;
  check(
    path.basename(workspace) === workspace &&
      !['.', '..', ''].includes(workspace),
    'invalid workspace'
  );
  const repo = path.join(HOME, 'repo-' + index, workspace);
  fs.mkdirSync(path.join(repo, 'repo-ops/script'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const script = path.join(repo, 'repo-ops/script/verify');
  if (integration !== 'none') {
    fs.writeFileSync(
      path.join(repo, 'repo-ops/config.toml'),
      '[verify]\nscript = "repo-ops/script/verify"\n'
    );
    const direct =
      '"$HOME/bin/verification-resources" run --workspace "$(basename "$VERIFICATION_REPO_ROOT")" --repo-root "$VERIFICATION_REPO_ROOT" --kind test --scope full --run-id "$VERIFICATION_RUN_ID" --request-id "$VERIFICATION_REQUEST_ID" --attempt-id "$VERIFICATION_ATTEMPT_ID" --requested 1 -- ';
    fs.writeFileSync(
      script,
      '#!/bin/sh\nexec ' +
        (integration === 'direct' ? direct : '') +
        'node "$HOME/gate.cjs"\n',
      { mode: 0o700 }
    );
  }
  fs.writeFileSync(
    path.join(repo, 'vitest.config.mjs'),
    'export default {test:{globals:true,cache:false}}'
  );
  for (let i = 0; i < files; i++) {
    fs.writeFileSync(
      path.join(repo, i + '.test.js'),
      [
        "import fs from 'node:fs';import {setTimeout as wait} from 'node:timers/promises';",
        "test('isolated check',async()=>{const root=process.env.HOME+'/';",
        'const id=process.env.SAMPLE+' +
          JSON.stringify(files > 1 ? '-' + i : '') +
          ';',
        "const event=kind=>fs.appendFileSync(root+'events',JSON.stringify({id,kind,at:Date.now(),pid:process.pid})+'\\n');",
        "event('start');while(!fs.existsSync(root+'release-'+id)&&!fs.existsSync(root+'all')) await wait(20);event('end');},60000);"
      ].join('\n')
    );
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', 'repo-ops', 'vitest.config.mjs');
  const tree = git(repo, 'write-tree');
  const sha = git(
    repo,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit-tree',
    tree,
    '-m',
    '격리 검증'
  );
  git(repo, 'update-ref', 'HEAD', sha);
  const observed = await inspectTarget(repo);
  check(
    observed.integration === integration,
    workspace + ' integration mismatch'
  );
  return { repo, workspace, script, sha, tree, integration };
}

const GATE = `
const fs=require('node:fs'),env=process.env,root=env.HOME+'/';
const id=env.SAMPLE||env.VERIFICATION_REQUEST_ID;
const event=kind=>fs.appendFileSync(root+'events',JSON.stringify({id,kind,at:Date.now(),pid:process.pid,grant:env.VERIFICATION_GRANTED})+'\\n');
if(env.REPO_OPS_VERIFY_PROGRESS_FD)fs.writeSync(3,'1\\n');
if(env.REPO_OPS_REPO_ROOT && fs.realpathSync(env.REPO_OPS_REPO_ROOT)!==process.cwd())process.exit(90);
if(id==='nested'){
  require('node:child_process').execFileSync(root+'bin/verification-resources',
    ['run','--workspace','beads-ui','--kind','test','--run-id','nested-child','--requested','1','--','true']);
}
if(id==='cancel'||id==='timeout'){
  process.on('SIGTERM',()=>{});
  require('node:child_process').spawn(process.execPath,['-e',
    "const fs=require('node:fs'),root=process.env.HOME+'/';process.on('SIGTERM',()=>{});setInterval(()=>{if(!fs.existsSync(root)||fs.existsSync(root+'all'))process.exit(0)},20)"
  ],{stdio:'ignore'});
}
event('start');
const timer=setInterval(()=>{
  if(!fs.existsSync(root))process.exit(92);
  if(fs.existsSync(root+'release-'+id)||fs.existsSync(root+'all')){
    clearInterval(timer);event('end');
  }
},20);
setTimeout(()=>process.exit(91),60000).unref();
`;

/** @param {string} scenario
 * @param {Target[]} targets
 * @param {number} deadline
 * @returns {Promise<Summary>}
 */
export async function exercise(scenario, targets, deadline) {
  check(
    HOME === process.cwd() &&
      HOME !== fs.realpathSync(os.userInfo().homedir) &&
      path.basename(HOME).startsWith('repo-verification-') &&
      !fs.existsSync(STATE) &&
      !process.env.XDG_STATE_HOME &&
      !process.env.VERIFICATION_PARENT,
    'isolation failed'
  );
  execFileSync(HOST, ['simulate', '--mode', 'shared', '--json'], {
    timeout: 10000
  });
  const policy_file = path.join(STATE, 'policy.json');
  const policy = privateRecord(policy_file);
  check(
    policy?.mode === 'auto' && policy.simulation === 'shared',
    'isolated policy missing'
  );
  const host = createVerificationQueue();
  fs.writeFileSync(path.join(HOME, 'gate.cjs'), GATE);
  const runner = createRepoOperationRunner({ term_grace_ms: 500 });
  /** @type {Summary} */
  const report = { scenario, runs: [], peak: 0, seats: [], remaining: 0 };
  /** @type {Array<{done:()=>boolean,cancel:()=>void}>} */
  const active = [];
  /** @type {Record<string,any>} */
  const operations = {};
  /** @param {string} [name]
   * @param {string} [kind]
   * @returns {Array<{id:string,kind:string,at:number,pid:number,grant?:string}>}
   */
  function events(name, kind) {
    return read('events')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line))
      .filter(
        (event) =>
          (!name || name === event.id) && (!kind || kind === event.kind)
      );
  }
  /** @param {string} id */
  const release = (id) => touch('release-' + id);
  /** @param {string} workspace
   * @param {string} run_id
   */
  const record = (workspace, run_id) =>
    privateRecord(
      path.join(STATE, 'runs', hash(workspace + '\n' + run_id) + '.json')
    );
  /** @param {()=>unknown} ready
   * @param {string} reason
   */
  async function until(ready, reason) {
    const limit = Math.min(deadline, Date.now() + 35000);
    while (!ready()) {
      check(Date.now() < limit, 'timed out ' + reason);
      await delay(40);
    }
  }
  /** @param {string} id
   * @param {string} workspace
   * @param {string} run_id
   * @param {()=>number|null|undefined} exit
   * @param {()=>void} cancel
   * @param {()=>string} log
   */
  function watch(id, workspace, run_id, exit, cancel, log) {
    const done = () => exit() !== undefined;
    active.push({ done, cancel });
    const status = () => record(workspace, run_id);
    /** @param {()=>unknown} ready */
    const wait = (ready) =>
      until(() => {
        if (ready()) {
          return true;
        }
        if (done()) {
          throw new Error(
            id + ' ended early ' + exit() + ' ' + log().slice(-700)
          );
        }
        return false;
      }, id);
    return {
      id,
      status,
      wait,
      cancel,
      started: () => wait(() => events(id, 'start').length),
      async completed() {
        await until(done, id + ' exit');
        check(exit() === 0, id + ' exit ' + exit() + ' ' + log().slice(-700));
      },
      /** @param {number|null} [expected] */
      async finish(expected = 0) {
        await until(done, id + ' exit');
        const rc = exit();
        check(rc === expected, id + ' exit ' + rc + ' ' + log().slice(-700));
        const row = status();
        const starts = expected === 125 ? [] : events(id, 'start');
        const ends = expected === 125 ? [] : events(id, 'end');
        if (expected === 0) {
          check(
            starts.length === 1 &&
              ends.length === 1 &&
              starts[0].at <= ends[0].at,
            id + ' start/end count'
          );
          check(
            row?.effective_scope === 'full' ||
              (row?.kind === 'typecheck' && row.effective_scope === 'short'),
            id + ' scope'
          );
        }
        const result = {
          name: id,
          workspace,
          origin: row?.origin ?? 'unknown',
          priority: row?.priority ?? 'unknown',
          start: starts[0]?.at ?? null,
          end: ends[0]?.at ?? null,
          exit: rc
        };
        report.runs.push(result);
        return result;
      }
    };
  }
  /** @param {Awaited<ReturnType<typeof fixture>>} item
   * @param {string} id
   * @param {boolean} [manual]
   */
  async function operation(item, id, manual = false) {
    const { repo, workspace, script, sha, tree } = item;
    const attempt_id = 'attempt-' + id;
    const op = {
      kind: 'verify',
      state: 'running',
      repo_id: repo,
      deploy_worktree: repo,
      verify_stage: 'post_merge',
      target_base: 'main',
      target_sha: sha,
      target_tree: tree,
      effective_base_sha: sha,
      attempt_id,
      source: manual ? 'manual' : 'automatic',
      subjects: [{ bead_id: manual ? 'manual' : 'UI-' + id, merged_sha: sha }]
    };
    operations[id] = op;
    savePrivate(queueFilePath(repo), { repo_operations: operations });
    if (manual) {
      saveManualVerification(HOME, id, op, operations);
    }
    const started = await runner.start({
      workspace: repo,
      repo,
      script_path: script,
      cwd: repo,
      operation_id: id,
      ...(!manual ? { bead_id: 'UI-' + id } : {}),
      attempt_id,
      target_sha: sha,
      target_base: 'main',
      effective_base_sha: sha,
      kind: 'verify',
      timeout_mode: id === 'timeout' ? 'total' : 'progress',
      timeout_ms: id === 'timeout' ? 2500 : id === 'B' ? 1500 : 45000
    });
    const marker = () => runner.readMarker(repo, id, attempt_id);
    const launch = () => runner.readLaunchMarker(repo, id, attempt_id);
    const cancel = () => {
      const pid = launch()?.pid;
      if (pid && !marker()) {
        process.kill(pid, 'SIGUSR2');
      }
    };
    const task = watch(
      id,
      workspace,
      attempt_id,
      () => marker()?.exit_code,
      cancel,
      () => (started.log_path ? fs.readFileSync(started.log_path, 'utf8') : '')
    );
    check(started.ok, id + ' ' + started.code);
    return { ...task, marker };
  }
  /** @param {Awaited<ReturnType<typeof fixture>>} item
   * @param {string} id
   * @param {string[]} argv
   * @param {string} run_id
   * @param {NodeJS.ProcessEnv} [env]
   */
  function launch(item, id, argv, run_id, env = {}) {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: item.repo,
      env: { ...process.env, SAMPLE: id, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    /** @type {number|null|undefined} */
    let code;
    child.stdout.on('data', (bytes) => {
      output += bytes;
    });
    child.stderr.on('data', (bytes) => {
      output += bytes;
    });
    child.once('error', (error) => {
      output += error.message;
      code = 127;
    });
    child.once('close', (rc) => {
      code = rc;
    });
    return watch(
      id,
      item.workspace,
      run_id,
      () => code,
      () => child.kill('SIGTERM'),
      () => output
    );
  }

  /** @param {Awaited<ReturnType<typeof fixture>>} item
   * @param {string} id
   * @param {string} [bead]
   * @param {boolean} [manual]
   * @param {boolean} [type]
   */
  function issue(item, id, bead = id, manual = false, type = false) {
    const request = {
      version: 1,
      worktree: item.repo,
      workspace: item.workspace,
      candidate: item.sha,
      route: 'check',
      kind: type ? 'typecheck' : 'test',
      scope: 'full',
      stage: type ? 'related' : 'pre-handoff',
      bead_id: 'UI-' + bead,
      attempt_id: 'session-' + id,
      owner: 'owner-' + id,
      owner_pid: process.pid,
      request_id: id,
      obligation: manual ? 'manual' : 'independent'
    };
    const file = path.join(HOME, id + '.json');
    savePrivate(file, request);
    const command = type
      ? ['typecheck', process.execPath, path.join(HOME, 'gate.cjs')]
      : ['test', 'vitest', 'run', '--maxWorkers=1', '--reporter=dot'];
    return {
      request,
      start: () =>
        launch(
          item,
          id,
          [process.execPath, ENTRY, ...command],
          digest(id) + '/' + request.kind,
          { VERIFICATION_QUEUE_FILE: file }
        )
    };
  }

  try {
    if (scenario === 'targets') {
      const repositories = await Promise.all(
        targets.map((item, index) => fixture(item, index))
      );
      const hidden = repositories.map((item) => item.repo);
      const visible = () =>
        visibleWorkspaceRoots({
          listWorkspaces: () =>
            repositories.map(({ repo }) => ({ path: repo })),
          listHidden: () => hidden
        });
      check(visible().length === 0, 'hidden repository visible');
      for (const [index, item] of repositories.entries()) {
        const id = 'target-' + index;
        hidden.shift();
        check(visible().includes(item.repo), 'new repository absent');
        if (item.integration === 'none') {
          check(
            !record(item.workspace, 'attempt-' + id) && !events(id).length,
            'undeclared verification ran'
          );
          continue;
        }
        const task = await operation(item, id);
        await task.started();
        hidden.push(item.repo);
        release(id);
        const result = await task.finish();
        check(
          result.origin === 'repo-ops' &&
            result.priority === 'worker' &&
            task.status().state === 'finished',
          id + ' unconfirmed admission'
        );
        check(
          item.integration === 'direct' ||
            task.status().parallelism_known === false,
          id + ' internal parallelism'
        );
      }
      const expected = targets.filter(
        (item) => item.integration !== 'none'
      ).length;
      const summary = await host.history();
      check(
        summary.days.reduce(
          (/** @type {number} */ total, /** @type {any} */ day) =>
            total + (day.outcomes.success ?? 0),
          0
        ) === expected,
        'seven-day result count'
      );
      check(
        events(undefined, 'start').length === expected &&
          (!expected ||
            fs.readdirSync(path.join(STATE, 'claims')).length === expected),
        'unexpected admissions'
      );
    } else {
      const repo = await fixture(
        { workspace: 'beads-ui', integration: 'wrapped' },
        0,
        scenario === 'seats' ? 9 : 1
      );
      if (scenario === 'order') {
        const other = await fixture(
          { workspace: 'another', integration: 'direct' },
          1
        );
        const first = await operation(repo, 'A');
        await first.started();
        const second = await operation(repo, 'B');
        await second.wait(() => second.status()?.reason === 'repo_operation');
        const independent = await operation(other, 'C');
        const issues = ['D', 'E'].map((id) => issue(repo, id).start());
        await Promise.all(
          [independent, ...issues].map((task) => task.started())
        );
        check(
          !events('B').length && second.status()?.granted === 0,
          'waiting operation took a seat'
        );
        release('A');
        const a = await first.finish();
        await second.started();
        release('B');
        const b = await second.finish();
        touch('all');
        const c = await independent.finish();
        const [d, e] = await Promise.all(issues.map((task) => task.finish()));
        check(
          a.end !== null &&
            b.start !== null &&
            a.end <= b.start &&
            c.end !== null &&
            c.end > b.start &&
            Math.max(...[a, c, d, e].map((row) => Number(row.start))) <
              Math.min(...[a, c, d, e].map((row) => Number(row.end))),
          'operation or issue intervals mismatch'
        );
        check(
          [a, b, c].every((row) => row.origin === 'repo-ops') &&
            [d, e].every((row) => row.origin === 'issue'),
          'unconfirmed origins'
        );
      } else if (scenario === 'nested') {
        const nested = await operation(repo, 'nested');
        await nested.started();
        const rows = Object.values(
          privateRecord(path.join(STATE, 'queue.json')).rows
        );
        check(
          rows.length === 1 &&
            rows[0].count === 1 &&
            !record(repo.workspace, 'nested-child'),
          'nested seat duplication'
        );
        release('nested');
        await nested.finish();
      } else if (scenario === 'timeout' || scenario === 'cancel') {
        const task = await operation(repo, scenario);
        await task.started();
        const group = task.status().pgid;
        if (scenario === 'cancel') {
          task.cancel();
        }
        await task.finish(scenario === 'timeout' ? 124 : null);
        const marker = task.marker();
        check(
          marker &&
            !marker.cleanup_unconfirmed &&
            (scenario === 'timeout' ? marker.timed_out : marker.cancelled),
          'unconfirmed shutdown'
        );
        report.remaining = processGroupAlive(group) === false ? 0 : 1;
        check(report.remaining === 0, 'leased process group survived');
      } else if (scenario === 'outage') {
        fs.unlinkSync(HOST);
        const a = await operation(repo, 'first');
        await a.started();
        const b = await operation(repo, 'next');
        await b.wait(() => b.status()?.reason === 'repo_operation');
        /** @param {string} id */
        function missing(id) {
          operations[id] = {
            ...operations.first,
            attempt_id: 'attempt-' + id,
            subjects: []
          };
          savePrivate(queueFilePath(repo.repo), {
            repo_operations: operations
          });
          return launch(
            repo,
            id,
            [
              process.execPath,
              ENTRY,
              'test',
              'vitest',
              'run',
              '--maxWorkers=6'
            ],
            'attempt-' + id,
            {
              VERIFICATION_REPO_ROOT: repo.repo,
              REPO_OPS_TARGET_SHA: repo.sha,
              REPO_OPS_TARGET_BASE: 'main',
              VERIFICATION_ATTEMPT_ID: 'attempt-' + id,
              VERIFICATION_RUN_ID: 'attempt-' + id,
              VERIFICATION_REQUEST_ID: id,
              VERIFICATION_DEADLINE_MS: String(Date.now() + 1500)
            }
          );
        }
        const expired = missing('expired');
        await expired.wait(() => expired.status()?.not_run);
        check(!events('next').length, 'serial exclusion lost');
        release('first');
        const first = await a.finish();
        await b.started();
        release('next');
        const next = await b.finish();
        check(
          Number(first.end) <= Number(next.start) &&
            events('next', 'start')[0].grant === '1',
          'fallback seat mismatch'
        );
        await missing('first').finish(125);
        await expired.finish(124);
        check(
          events('first', 'start').length === 1 && !events('expired').length,
          'duplicate fallback'
        );
      } else if (scenario === 'priority') {
        savePrivate(policy_file, { ...policy, target: 2 });
        const original = issue(repo, 'previous', 'prior');
        release('previous');
        const before = await original.start().finish();
        const result = await host.call('result', original.request);
        check(
          result.confirmed_ms &&
            result.exit === 0 &&
            before.priority === 'ordinary',
          'previous result unconfirmed'
        );
        const previous = {
          version: 1,
          request_id: original.request.request_id,
          owner: original.request.owner,
          generation: result.generation,
          candidate: result.candidate,
          exit: result.exit,
          confirmed_ms: result.confirmed_ms
        };
        const prior = await operation(repo, 'original-click', true);
        await prior.started();
        release('original-click');
        const clicked = await prior.finish();
        check(clicked.priority === 'ordinary', 'first click promoted');
        Object.assign(operations['original-click'], {
          state: 'succeeded',
          exit_code: 0,
          finished_at: clicked.end
        });
        const direct = (/** @type {string} */ id) =>
          launch(
            repo,
            id,
            [
              HOST,
              'run',
              '--workspace',
              repo.workspace,
              '--kind',
              'test',
              '--scope',
              'full',
              '--run-id',
              id,
              '--requested',
              '1',
              '--',
              process.execPath,
              path.join(HOME, 'gate.cjs')
            ],
            id
          );
        const held = direct('held');
        await held.started();
        const ordinary = direct('ordinary');
        await ordinary.wait(() => ordinary.status()?.state === 'waiting');
        const click = await operation(repo, 'click', true);
        await click.wait(() => click.status()?.priority === 'worker');
        /** @param {string} id */
        const approved = (id) => {
          const manual = issue(repo, id, 'prior', true);
          savePrivate(
            path.join(host.directory, 'manual-' + digest(id)),
            {
              version: 1,
              source: 'conversation',
              approved: true,
              approval_id: 'answer',
              request: manual.request,
              previous
            },
            true
          );
          return manual;
        };
        const approved_request = approved('conversation');
        const conversation = approved_request.start();
        await conversation.wait(
          () => conversation.status()?.priority === 'worker'
        );
        release('held');
        await held.finish();
        for (const task of [click, conversation, ordinary]) {
          await task.started();
          release(task.id);
          await task.finish();
        }
        const order = events(undefined, 'start').map((row) => row.id);
        check(
          order.slice(-3).join(',') === 'click,conversation,ordinary',
          'manual priority order'
        );
        await approved_request.start().completed();
        check(
          events('conversation', 'start').length === 1,
          'manual replay duplicated execution'
        );
        await approved('reuse').start().finish(125);
        check(!events('reuse').length, 'approval reused');
      } else if (scenario === 'seats') {
        const first = launch(
          repo,
          'seat',
          [process.execPath, ENTRY, 'test', 'vitest', 'run', '--maxWorkers=6'],
          'first/test',
          {
            VERIFICATION_RUN_ID: 'first',
            VERIFICATION_BEAD_ID: 'UI-first',
            VERIFICATION_ATTEMPT_ID: 'first'
          }
        );
        const starts = () =>
          events(undefined, 'start').filter((event) =>
            event.id.startsWith('seat-')
          );
        await first.wait(() => starts().length === 6);
        report.seats.push(first.status().current_granted);
        const other = issue(repo, 'tsc', 'types', false, true).start();
        await other.wait(() => other.status()?.state === 'waiting');
        release(starts()[0].id);
        await other.started();
        report.seats.push(first.status().current_granted);
        check(
          starts().length === 6 &&
            other.status().effective_scope === 'short' &&
            other.status().granted === 1,
          'typecheck classification or seat'
        );
        release('tsc');
        await other.finish();
        const history = Array.from({ length: 6 }, (_, i) => ({
          instance_id: 'recovered',
          seq: i + 1,
          at_ms: Date.now() - (5 - i) * 5000,
          memory_pressure: 'normal',
          cpu_idle_pct: 80,
          loop_delay_ms: 1
        }));
        savePrivate(path.join(STATE, 'pressure.json'), {
          version: 1,
          cores: 10,
          ...history[5],
          history
        });
        await first.wait(() => starts().length === 7);
        report.seats.push(first.status().current_granted);
        check(report.seats.join(',') === '6,5,6', 'seat recovery');
        touch('all');
        await first.wait(() => starts().length === 9);
        await first.completed();
        check(first.status()?.state === 'finished', 'unconfirmed seat release');
        check(
          new Set(starts().map((event) => event.id)).size === 9,
          'duplicate Vitest file'
        );
        for (const event of starts()) {
          const ends = events(event.id, 'end');
          check(ends.length === 1, 'unconfirmed Vitest file');
          report.runs.push({
            name: event.id,
            workspace: repo.workspace,
            origin: first.status().origin,
            priority: first.status().priority,
            start: event.at,
            end: ends[0].at,
            exit: 0
          });
        }
      } else {
        throw new Error('unknown rollout scenario');
      }
    }
    let count = 0;
    for (const event of events()) {
      count += event.kind === 'start' ? 1 : -1;
      report.peak = Math.max(count, report.peak);
    }
    check(scenario !== 'seats' || report.peak === 6, 'seat peak');
    check(!active.some((task) => !task.done()), 'unfinished verification');
    return report;
  } finally {
    touch('all');
    const grace = Date.now() + 4000;
    while (active.some((task) => !task.done()) && Date.now() < grace) {
      await delay(40);
    }
    for (const task of active) {
      if (!task.done()) {
        task.cancel();
      }
    }
    const stopped = Date.now() + 6500;
    while (active.some((task) => !task.done()) && Date.now() < stopped) {
      await delay(40);
    }
    check(
      active.every((task) => task.done()),
      'isolated process cleanup unconfirmed'
    );
  }
}
