import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const CHECKOUT = path.join(
  os.homedir(),
  'GitHub',
  'dotfiles',
  'src',
  'shell',
  'bin',
  'verification-resources'
);

/**
 * The installed CLI locates its Python package from its real executable,
 * independently of the isolated HOME that holds the test journal.
 *
 * @param {string[]} programs
 */
function verifiedProvider(programs) {
  for (const program of programs) {
    if (!fs.existsSync(program)) {
      continue;
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-version-'));
    try {
      const resolved = fs.realpathSync(program);
      const parent = path.dirname(path.dirname(resolved));
      const runtime =
        path.basename(parent) === 'shell'
          ? path.dirname(parent)
          : path.join(
              parent,
              '.local',
              'share',
              'projectmgr',
              'current',
              'src'
            );
      const module = path.join(
        runtime,
        'shell',
        'lib',
        'verification_resources',
        'queue.py'
      );
      if (!fs.existsSync(module)) {
        continue;
      }
      const options = {
        cwd: home,
        encoding: /** @type {const} */ ('utf8'),
        timeout: 5000,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          PYTHONDONTWRITEBYTECODE: '1'
        }
      };
      const result = spawnSync(resolved, ['capabilities', '--json'], options);
      if (result.status !== 0) {
        continue;
      }
      const probe = JSON.parse(result.stdout);
      if (
        probe.queue_version !== 1 ||
        !['run', 'turn', 'begin-write', 'observe', 'retarget'].every((key) =>
          probe.features?.includes(key)
        )
      ) {
        continue;
      }
      const imported = spawnSync(
        'python3',
        [
          '-I',
          '-B',
          '-c',
          `import sys,pathlib
sys.path.insert(0,sys.argv[1])
from shell.lib.verification_resources import queue
assert queue.VERSION==1 and pathlib.Path(queue.__file__).samefile(sys.argv[2])`,
          runtime,
          module
        ],
        options
      );
      if (imported.status === 0) {
        return {
          program: resolved,
          runtime,
          priority: probe.features.includes('priority-v1')
        };
      }
    } catch {
      // An incomplete checkout can still have a working installed provider.
    } finally {
      removeTempDir(home);
    }
  }
  return { program: '', runtime: '' };
}

const {
  program: PROVIDER,
  runtime: PROVIDER_RUNTIME,
  priority: PRIORITY
} = verifiedProvider([
  CHECKOUT,
  path.join(os.homedir(), 'bin', 'verification-resources')
]);

/**
 * @param {string} [workspace]
 * @param {string} [provider]
 */
async function isolated(workspace = 'beads-ui', provider = PROVIDER) {
  const { createVerificationQueue } = await import('./verification-queue.js');
  const { createLandingTurns } = await import('./verification-turns.js');
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-turns-'))
  );
  onTestFinished(() => removeTempDir(home));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.symlinkSync(provider, path.join(home, 'bin', 'verification-resources'));
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    '#!/bin/sh\nset -e\ngit diff --exit-code\ngit rev-parse HEAD^\n',
    { mode: 0o700 }
  );
  const env = {
    HOME: home,
    PATH: path.join(home, 'bin') + path.delimiter + process.env.PATH,
    PYTHONDONTWRITEBYTECODE: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file'
  };
  const repo = path.join(home, workspace);
  fs.mkdirSync(repo);
  /** @param {...string} args */
  function git(...args) {
    return execFileSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args
      ],
      { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
  }
  const remote = path.join(home, 'target.git');
  git('init', '--bare', '-b', 'main', remote);
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', remote);
  git('commit', '--allow-empty', '-m', 'initial');
  git('push', 'origin', 'HEAD:main');
  const host = createVerificationQueue(home);
  const turns = createLandingTurns(repo, host);
  const tip = () =>
    git('ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0];
  /** @param {number} i */
  const candidate = (i) => ({
    bead_id: 'UI-' + i,
    repo,
    origin: 'origin',
    branch: 'main',
    base_sha: tip(),
    head_sha: git('rev-parse', 'HEAD'),
    pr_url: 'https://github.com/fixture/project/pull/' + i,
    active: () => true
  });
  /** @param {number} i */
  const quick = (i) => ({
    version: 1,
    owner: 'session-' + i,
    request_id: 'direct-' + i,
    owner_pid: process.pid,
    workspace: 'beads-ui',
    worktree: repo,
    remote,
    branch: 'main',
    route: 'quick_fix',
    kind: 'test',
    scope: 'full',
    stage: 'landing',
    candidate: git('rev-parse', 'HEAD'),
    base_sha: tip()
  });
  /**
   * @param {Record<string,unknown>} descriptor
   * @param {NodeJS.ProcessEnv} [extra]
   */
  function check(descriptor, extra = {}) {
    const runner = path.resolve(
      import.meta.dirname,
      '../../scripts/run-verification.js'
    );
    const file = path.join(home, 'check.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ ...descriptor, route: 'check', stage: 'pre-handoff' }),
      { mode: 0o600 }
    );
    const result = spawnSync(
      process.execPath,
      [runner, 'test', 'vitest', 'run'],
      {
        env: { ...env, ...extra, VERIFICATION_QUEUE_FILE: file },
        cwd: repo,
        timeout: 15000
      }
    );
    return result.status;
  }
  return { env, home, repo, git, host, turns, tip, candidate, quick, check };
}

test.skipIf(!PRIORITY).each([
  { limit: 1, unstarted: false },
  { limit: 2, unstarted: false },
  { limit: 1, unstarted: true }
])(
  'keeps the original managed check limit when the operation id changes ($limit, unstarted=$unstarted)',
  async ({ limit, unstarted }) => {
    const {
      createLandingTurns,
      operationTurn,
      operationContext,
      LandingIssue
    } = await import('./verification-turns.js');
    const { savePrivate, digest } = await import('./verification-queue.js');
    const { env, home, repo, git, host, tip, candidate } = await isolated();
    const deadline_ms = Date.now() + 60000;
    const target = {
      ...candidate(1),
      refresh: async () => tip(),
      authority_key: 'approved',
      deadline_ms
    };
    const clock = { now: Date.now, sleep: async () => {} };
    const first = await createLandingTurns(repo, host, clock).acquire(target);
    const checkout = path.join(home, 'checkout');
    git('worktree', 'add', '--detach', checkout, target.base_sha);
    const tree = git('write-tree');
    const binding = { token: first.token, checkout, tree };
    const operation = {
      repo_id: repo,
      deploy_worktree: checkout,
      target_sha: target.head_sha,
      effective_base_sha: target.base_sha,
      target_base: target.branch,
      target_tree: tree,
      subjects: [{ bead_id: target.bead_id, merged_sha: target.head_sha }]
    };
    const id = 'initial';
    operationTurn(id, binding, host);
    const file = await operationContext(id, operation, host);
    const check = {
      ...first.token,
      owner_pid: process.pid,
      route: 'check',
      turn: first.token,
      stage: 'repo-ops-typecheck',
      attempt_limit: limit,
      request_id: id + '/typecheck',
      kind: 'typecheck',
      scope: 'short',
      attempt_id: 'original',
      deadline_ms
    };
    // The PR adapter reads the original limit from an already bound request.
    await host.call('submit', check);
    savePrivate(
      path.join(host.directory, digest(check.request_id) + '.binding'),
      {
        owner: check.owner,
        stage: check.stage,
        scope: check.scope,
        kind: check.kind,
        worktree: check.worktree,
        bead_id: check.bead_id,
        turn: first.token.request_id,
        target: check.remote,
        branch: check.branch,
        obligation: null
      }
    );
    const runner = path.resolve(
      import.meta.dirname,
      '../../scripts/run-verification.js'
    );
    const child = spawnSync(
      process.execPath,
      [runner, 'typecheck', process.execPath, '-e', 'console.log("started")'],
      {
        cwd: checkout,
        env: {
          ...env,
          ...(unstarted ? { GIT_ALLOW_PROTOCOL: 'none' } : {}),
          VERIFICATION_PR_CONTEXT: file,
          VERIFICATION_REQUEST_ID: id,
          VERIFICATION_RUN_ID: id,
          VERIFICATION_ATTEMPT_ID: check.attempt_id,
          VERIFICATION_BEAD_ID: target.bead_id,
          REPO_OPS_TARGET_SHA: target.head_sha,
          REPO_OPS_TARGET_BASE: target.branch
        },
        encoding: 'utf8',
        timeout: 15000
      }
    );
    expect(file).toBeTruthy();
    const before = await host.call('status', check);
    if (unstarted) {
      expect(child.status).not.toBe(0);
      expect(before).toMatchObject({
        attempts: 0,
        state: 'paused',
        reason: 'candidate_unconfirmed'
      });
    } else {
      expect(child.status, child.stderr).toBe(0);
      expect(before).toMatchObject({
        attempts: 1,
        attempt_limit: limit,
        state: 'finished',
        exit: 0
      });
      git('commit', '-qm', 'competitor', '--allow-empty');
      git('push', 'origin', 'HEAD:main');
      git('-C', checkout, 'checkout', '--detach', tip());
    }

    await first.recover(
      unstarted
        ? new LandingIssue('landing_read_failed')
        : new LandingIssue('landing_base_moved', tip())
    );
    const restored = await createLandingTurns(repo, host, clock).acquire({
      ...target,
      base_sha: tip()
    });
    operationTurn('next', { ...binding, token: restored.token }, host);
    const next = operationContext(
      'next',
      { ...operation, effective_base_sha: tip() },
      host
    );

    if (limit === 1 && !unstarted) {
      await expect(next).rejects.toMatchObject({
        code: 'landing_check_exhausted'
      });
    } else {
      const reference = await next;
      expect(reference).toBe(
        path.join(host.directory, 'operation-' + digest(id))
      );
      const resumed = spawnSync(
        process.execPath,
        [runner, 'typecheck', process.execPath, '-e', 'console.log("started")'],
        {
          cwd: checkout,
          env: {
            ...env,
            VERIFICATION_PR_CONTEXT: reference,
            VERIFICATION_REQUEST_ID: id,
            VERIFICATION_RUN_ID: 'replacement',
            VERIFICATION_ATTEMPT_ID: 'original',
            VERIFICATION_BEAD_ID: target.bead_id,
            REPO_OPS_TARGET_SHA: target.head_sha,
            REPO_OPS_TARGET_BASE: target.branch
          },
          encoding: 'utf8',
          timeout: 15000
        }
      );
      expect(resumed.status, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain('started');
    }
    const after = await host.call('status', {
      version: 1,
      request_id: check.request_id,
      owner: check.owner
    });
    expect(after).toMatchObject({
      ticket: before.ticket,
      deadline_ms,
      attempts: limit,
      attempt_limit: limit,
      state: 'finished',
      exit: 0
    });
    await restored.release();
  },
  30000
);

test.skipIf(!PRIORITY)(
  'rejects cancelled and withdrawn turns but accepts a separately approved head',
  async () => {
    const { createLandingTurns, LandingIssue } =
      await import('./verification-turns.js');
    const { host, repo, git, candidate, tip } = await isolated();
    const clock = { now: Date.now, sleep: async () => {} };
    let active = true;
    const target = {
      ...candidate(3),
      authority_key: 'approved',
      refresh: async () => tip(),
      active: () => active
    };
    const first = await createLandingTurns(repo, host, clock).acquire(target);
    await first.recover(new LandingIssue('landing_read_failed'));
    active = false;

    await expect(
      createLandingTurns(repo, host, clock).acquire(target)
    ).rejects.toMatchObject({ code: 'landing_authority_changed' });
    active = true;
    git('commit', '-qm', 'new approved head', '--allow-empty');
    const new_head = { ...target, head_sha: git('rev-parse', 'HEAD') };
    await expect(
      createLandingTurns(repo, host, clock).acquire(new_head)
    ).rejects.toMatchObject({ code: 'landing_authority_changed' });
    const next = await createLandingTurns(repo, host, clock).acquire({
      ...new_head,
      authority_key: 'new-approval',
      manual_key: 'click-2'
    });
    expect(next.token.request_id).not.toBe(first.token.request_id);
    await host.call('cancel', next.token);
    await expect(next.begin()).rejects.toMatchObject({
      code: 'landing_owner_changed'
    });
    expect(await host.call('status', next.token)).toMatchObject({
      state: 'cancelled',
      attempts: 0
    });
  },
  30000
);

test.skipIf(!PRIORITY)(
  'accepts a newly approved automatic head without reopening the previous grant',
  async () => {
    const { createLandingTurns } = await import('./verification-turns.js');
    const { repo, git, host, candidate, tip } = await isolated();
    const grant = {
      ...candidate(5),
      authority_key: 'auto-1',
      refresh: async () => tip()
    };
    const first = await createLandingTurns(repo, host).acquire(grant);
    await first.release();
    const renewed = createLandingTurns(repo, host);
    await expect(
      renewed.acquire({ ...grant, authority_key: 'auto-2' })
    ).rejects.toMatchObject({ code: 'landing_authority_changed' });
    git('commit', '-qm', 'reviewed repair', '--allow-empty');
    const updated = { ...grant, head_sha: git('rev-parse', 'HEAD') };
    await expect(renewed.acquire(updated)).rejects.toMatchObject({
      code: 'landing_authority_changed'
    });
    await expect(
      renewed.acquire({
        ...updated,
        authority_key: 'auto-2',
        approved_head_sha: grant.head_sha
      })
    ).rejects.toMatchObject({ code: 'landing_authority_changed' });

    const next = await renewed.acquire({
      ...updated,
      authority_key: 'auto-2',
      approved_head_sha: updated.head_sha
    });

    expect(next.token.request_id).not.toBe(first.token.request_id);
    expect(await host.call('status', first.token)).toMatchObject({
      state: 'paused',
      attempts: 0
    });
    expect(await host.call('status', next.token)).toMatchObject({
      state: 'held',
      attempts: 0,
      priority: 'pr'
    });
    await next.release();
  },
  30000
);

test.skipIf(!PRIORITY).each(['retarget', 'resume'])(
  'reconciles a lost check %s acknowledgement using its original ticket',
  async (lost) => {
    const {
      createLandingTurns,
      operationTurn,
      operationContext,
      LandingIssue
    } = await import('./verification-turns.js');
    const { repo, host, candidate, tip, git } = await isolated('dotfiles');
    const target = {
      ...candidate(6),
      authority_key: 'auto-1',
      refresh: async () => tip()
    };
    const clock = { now: Date.now, sleep: async () => {} };
    const first = await createLandingTurns(repo, host, clock).acquire(target);
    const tree = git('write-tree');
    const operation = {
      repo_id: repo,
      deploy_worktree: repo,
      target_tree: tree,
      target_sha: target.head_sha,
      effective_base_sha: target.base_sha,
      target_base: 'main',
      attempt_id: 'attempt',
      subjects: [{ bead_id: target.bead_id, merged_sha: target.head_sha }]
    };
    const id = 'verify-6';
    operationTurn(id, { token: first.token, checkout: repo, tree }, host);
    await operationContext(id, operation, host);
    const descriptor = {
      ...first.token,
      request_id: id,
      route: 'check',
      stage: 'required',
      turn: first.token,
      attempt_id: 'attempt'
    };
    const original = await host.call('submit', descriptor);
    await first.recover(new LandingIssue('landing_read_failed'));
    expect(await host.call('status', descriptor)).toMatchObject({
      state: 'paused',
      reason: 'turn_lost'
    });
    const call = host.call;
    /** @type {string[]} */
    const changes = [];
    host.call = async (action, data) => {
      const row = await call(action, data);
      if (data.request_id === id && ['resume', 'retarget'].includes(action)) {
        changes.push(action);
        if (action === lost) {
          throw new Error('response lost');
        }
      }
      return row;
    };
    const restored = await createLandingTurns(repo, host, clock).acquire(
      target
    );
    operationTurn(
      'next',
      { token: restored.token, checkout: repo, tree },
      host
    );

    await operationContext('next', operation, host);

    expect(changes).toEqual(['retarget', 'resume']);
    expect(await host.call('status', descriptor)).toMatchObject({
      ticket: original.ticket,
      state: 'waiting',
      attempts: 0,
      priority: 'pr'
    });
    await restored.release();
  },
  30000
);

test.skipIf(!PRIORITY).each(['dotfiles', 'beads-ui'])(
  'binds the priority adapter to a live %s checkout and rejects a replaced fence',
  async (workspace) => {
    const { operationContext } = await import('./verification-turns.js');
    const { digest, savePrivate } = await import('./verification-queue.js');
    const { env, home, repo, git, host, turns, candidate } =
      await isolated(workspace);
    const target = candidate(1);
    const held = await turns.acquire(target);
    const checkout = path.join(home, 'verify');
    git('worktree', 'add', '--detach', checkout, target.base_sha);
    const operation_id = 'verify-1';
    const binding = { token: held.token, checkout, tree: git('write-tree') };
    const file = path.join(host.directory, 'operation-' + digest(operation_id));
    savePrivate(file, binding);
    const operation = {
      repo_id: repo,
      deploy_worktree: checkout,
      target_sha: target.head_sha,
      target_base: target.branch,
      effective_base_sha: target.base_sha,
      target_tree: binding.tree,
      subjects: [{ bead_id: target.bead_id, merged_sha: target.head_sha }]
    };

    const live = await operationContext(operation_id, operation, host);

    expect(live).toBe(file);
    const legacy = { ...host, supports: async () => false };
    expect(await operationContext(operation_id, operation, legacy)).toBe(
      workspace === 'beads-ui' ? file : undefined
    );
    await expect(
      operationContext(operation_id, operation, {
        ...host,
        supports: async () => {
          throw new Error('lost probe');
        }
      })
    ).rejects.toThrow();
    if (workspace === 'beads-ui') {
      const run = spawnSync(
        process.execPath,
        [
          path.resolve(
            import.meta.dirname,
            '../../scripts/run-verification.js'
          ),
          'typecheck',
          process.execPath,
          '-e',
          'console.log(process.cwd())'
        ],
        {
          cwd: checkout,
          env: {
            ...env,
            VERIFICATION_REQUEST_ID: operation_id,
            VERIFICATION_RUN_ID: 'a1',
            VERIFICATION_PR_CONTEXT: live,
            VERIFICATION_ATTEMPT_ID: 'a1',
            VERIFICATION_BEAD_ID: target.bead_id,
            REPO_OPS_TARGET_SHA: target.head_sha,
            REPO_OPS_TARGET_BASE: target.branch
          },
          encoding: 'utf8',
          timeout: 15000
        }
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(checkout);
      const status = await host.call('status', {
        version: 1,
        owner: held.token.owner,
        request_id: operation_id + '/typecheck'
      });
      expect(status).toMatchObject({ attempts: 1, state: 'finished', exit: 0 });
      // A status lookup recomputes eligibility after the owning process exits.
      const runs = path.join(
        home,
        '.local',
        'state',
        'verification-resources',
        'v1',
        'runs'
      );
      const applied = fs
        .readdirSync(runs)
        .map((name) =>
          JSON.parse(fs.readFileSync(path.join(runs, name), 'utf8'))
        );
      expect(applied).toContainEqual(
        expect.objectContaining({
          run_id: 'a1/typecheck',
          priority: 'pr',
          state: 'finished'
        })
      );
    }
    savePrivate(file, { ...binding, tree: 'f'.repeat(40) });
    await expect(
      operationContext(operation_id, operation, host)
    ).rejects.toThrow();
    savePrivate(file, binding);
    await held.release();
    await expect(
      operationContext(operation_id, operation, host)
    ).rejects.toThrow();
  },
  30000
);

const INSTALLED = path.join(os.homedir(), 'bin', 'verification-resources');
const WORKFLOW = path.join(
  os.homedir(),
  '.codex',
  'skills',
  'workflow',
  'scripts'
);
const REPAIR = path.join(WORKFLOW, 'worker-repair-check.py');
const RUNNER = path.resolve(
  import.meta.dirname,
  '../../scripts/run-verification.js'
);
const installed_features = fs.existsSync(INSTALLED)
  ? JSON.parse(
      execFileSync(INSTALLED, ['capabilities', '--json'], { encoding: 'utf8' })
    ).features
  : [];
const rounds_supported =
  fs.existsSync(REPAIR) && installed_features.includes('worker-progress-v1');
const stopped_supported = installed_features.includes('stopped-check-v1');

test.skipIf(!rounds_supported)(
  'confirms an approved recheck only for the Worker session that resumed the turn',
  async () => {
    const { home, repo, env, git, quick } = await isolated(
      'beads-ui',
      INSTALLED
    );
    const bead_id = 'UI-1';
    const worktree = path.join(repo, '.worktrees', bead_id);
    // The host binds the approved command to this worktree's runner path.
    fs.symlinkSync(path.dirname(RUNNER), path.join(repo, 'scripts'));
    git('add', 'scripts');
    git('commit', '-m', 'runner');
    git('push', 'origin', 'HEAD:main');
    const runner = path.join(worktree, 'scripts', 'run-verification.js');
    git('worktree', 'add', '-b', bead_id, worktree);
    fs.writeFileSync(path.join(worktree, 'change'), 'ready');
    git('-C', worktree, 'add', 'change');
    git('-C', worktree, 'commit', '-m', 'change');
    planVitest(home, worktree, [{ exit: 1 }, { exit: 0 }]);
    const original = 'UI-1-1823344567890-1';
    const resumed = 'UI-1-1823344567890-2';
    const worker = {
      ...env,
      WORKFLOW_BEAD_ID: bead_id,
      BDUI_ATTEMPT_ID: original,
      CODEX_THREAD_ID: 'thread-1',
      CODEX_SILENT: '1',
      BDUI_WORKER_DECISION: '1'
    };
    const options = {
      cwd: worktree,
      env: worker,
      encoding: /** @type {const} */ ('utf8'),
      timeout: 20000
    };
    const base = quick(1);
    function prepareTurn() {
      const ready = JSON.parse(
        execFileSync(
          'python3',
          [
            path.join(WORKFLOW, 'land-quick-fix.py'),
            '--repo',
            worktree,
            '--remote',
            'origin',
            '--base',
            'main',
            '--pinned-base',
            base.base_sha,
            '--path',
            'change',
            '--message',
            'change',
            '--prepare-turn',
            '--execution',
            '-'
          ],
          {
            ...options,
            input: JSON.stringify({
              bead_id,
              parent_id: original,
              owner_pid: process.pid,
              request_id: 'landing'
            })
          }
        )
      );
      expect(ready.result).toBe('ready');
      return ready.turn;
    }
    const command = ['vitest', 'run'];
    /**
     * @param {string} owner
     * @param {ReturnType<typeof prepareTurn>} turn
     */
    function approve(owner, turn) {
      const approval = path.join(home, owner + '.json');
      fs.writeFileSync(
        approval,
        JSON.stringify({
          approval_id: owner,
          approved: true,
          paths: ['change'],
          progress_version: 1,
          repair_allowed: false,
          command: [process.execPath, runner, 'managed-child', ...command],
          request: {
            ...base,
            worktree,
            bead_id,
            owner,
            attempt_id: owner,
            request_id: owner,
            route: 'check',
            stage: 'pre-handoff',
            obligation: 'automatic',
            candidate: turn.candidate,
            turn,
            attempt_limit: 1
          }
        }),
        { mode: 0o600 }
      );
      const receipt = spawnSync(
        'python3',
        [REPAIR, '--approval', approval],
        options
      );
      expect(receipt.status, receipt.stdout + receipt.stderr).toBe(0);
      return JSON.parse(receipt.stdout).file;
    }
    /**
     * @param {string} file
     * @param {string} [thread]
     */
    function launch(file, thread = worker.CODEX_THREAD_ID) {
      return spawnSync(process.execPath, [runner, 'test', ...command], {
        ...options,
        env: {
          ...worker,
          CODEX_THREAD_ID: thread,
          VERIFICATION_QUEUE_FILE: file
        }
      });
    }
    const first = launch(approve(original, prepareTurn()));
    expect(first.status, first.stderr).toBe(1);
    const turn = prepareTurn();
    const identity = {
      bead_id,
      repo,
      runner: 'codex',
      session_id: worker.CODEX_THREAD_ID,
      target_base: 'main',
      kind: 'implementation',
      dispatch_route: 'quick_fix',
      exec_profile: {}
    };
    const key = createHash('sha256').update(repo).digest('hex').slice(0, 12);
    const state = path.join(home, '.local/state/bdui', 'beads-ui-' + key);
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(state, 'queue.json'),
      JSON.stringify({
        attempts: {
          [original]: { ...identity, attempt_id: original, status: 'waiting' },
          [resumed]: {
            ...identity,
            attempt_id: resumed,
            status: 'running',
            continuation_mode: 'session',
            resumed_from: original
          }
        }
      }),
      { mode: 0o600 }
    );
    worker.BDUI_ATTEMPT_ID = resumed;
    const file = approve(resumed, turn);

    const rejected = launch(file, 'another-thread');
    const result = launch(file);

    expect(result.status, result.stderr).toBe(0);
    expect(rejected.status, rejected.stderr).toBe(125);
    expect(runCount(home)).toBe(2);
  },
  60000
);

test.skipIf(!rounds_supported)(
  'worker_decision_roundtrip refreshes only the failed check on the same PR turn',
  async () => {
    const { createLandingTurns, operationTurn, operationContext } =
      await import('./verification-turns.js');
    const { privateRecord } = await import('./verification-queue.js');
    const { home, env, git, host, repo, candidate, tip } = await isolated(
      'beads-ui',
      INSTALLED
    );
    const checkout = path.join(home, 'verification');
    const target = candidate(1);
    git('worktree', 'add', '--detach', checkout, target.base_sha);
    const tree = git('write-tree');
    const starts = path.join(home, 'starts');
    /** @type {Set<string>} */
    const ids = new Set();
    /** @type {Set<string>} */
    const originals = new Set();
    const renew = (/** @type {number} */ index) =>
      createLandingTurns(repo, host).acquire({
        ...target,
        authority_key: 'approval-' + index,
        refresh: async () => tip(),
        approved_head_sha: target.head_sha,
        ...(index > 1
          ? {
              progress: {
                operation_id: 'verification-' + (index - 1),
                related_sha256: String(index).repeat(64)
              }
            }
          : {})
      });
    for (let i = 1; i <= 3; i++) {
      const turn = await renew(i);
      ids.add(turn.token.request_id);
      const operation_id = 'verification-' + i;
      const operation = {
        repo_id: repo,
        deploy_worktree: checkout,
        attempt_id: 'attempt-' + i,
        target_sha: target.head_sha,
        target_base: target.branch,
        effective_base_sha: target.base_sha,
        target_tree: tree,
        subjects: [{ bead_id: target.bead_id, merged_sha: target.head_sha }],
        ...(i > 1 ? { retry_of: 'verification-' + (i - 1) } : {})
      };
      operationTurn(
        operation_id,
        { token: turn.token, checkout, tree, priority_required: true },
        host
      );
      const file = await operationContext(operation_id, operation, host);
      const reference = privateRecord(String(file)).reference;
      originals.add(reference.request_id);
      const start = () =>
        spawnSync(
          process.execPath,
          [
            RUNNER,
            'typecheck',
            process.execPath,
            '-e',
            'const fs=require("fs");fs.appendFileSync(process.env.HOME+"/starts","run\\n");console.log(process.env.VERIFICATION_ATTEMPT_ID);process.exit(fs.readFileSync(process.env.HOME+"/starts","utf8").trim().split("\\n").length<3?1:0)'
          ],
          {
            cwd: checkout,
            env: {
              ...env,
              VERIFICATION_REQUEST_ID: reference.request_id,
              VERIFICATION_RUN_ID: operation_id,
              VERIFICATION_PR_CONTEXT: file,
              VERIFICATION_ATTEMPT_ID: reference.attempt_id,
              VERIFICATION_BEAD_ID: target.bead_id,
              REPO_OPS_TARGET_SHA: target.head_sha,
              REPO_OPS_TARGET_BASE: target.branch
            },
            encoding: 'utf8',
            timeout: 15000
          }
        );
      const run = start();
      expect(run.status, run.stderr).toBe(i === 3 ? 0 : 1);
      expect(start().status).toBe(run.status);
      await turn.checked(
        { operation_id },
        {
          operation_id,
          head_sha: target.head_sha,
          effective_base_sha: target.base_sha,
          state: i === 3 ? 'succeeded' : 'failed',
          reason: i === 3 ? null : 'script_failed'
        }
      );
      await turn.release();
      if (i < 3) {
        await expect(renew(i + 2)).rejects.toThrow('landing_authority_changed');
      }
    }
    expect(fs.readFileSync(starts, 'utf8')).toBe('run\n'.repeat(3));
    expect(ids.size).toBe(1);
    expect(originals.size).toBe(3);
  },
  60000
);

test.skipIf(!rounds_supported)(
  'decision_once recovers a reserved conflict after diagnosis and fences reply consumption',
  async () => {
    const { home } = await isolated('beads-ui', INSTALLED);
    const {
      negotiateWorkerDecision,
      workerDecisionEnv,
      decideWorkerStop,
      workerAnswer,
      pendingWorkerConflict,
      workerRecoveryReady,
      claimDecisionNotice
    } = await import('./work-recovery-policy.js');
    const { savePrivate } = await import('./verification-queue.js');
    const installed = path.join(home, '.codex', 'skills', 'workflow');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.symlinkSync(path.dirname(WORKFLOW), installed);
    const pin = await negotiateWorkerDecision({
      home,
      repo: path.resolve(import.meta.dirname, '../..'),
      runner: 'codex',
      attempt_id: 'worker-1',
      lane: 'headless'
    });
    if (!pin) {
      throw new Error('missing launch');
    }
    const file = workerDecisionEnv(pin, home).BDUI_WORKER_DECISION_FILE;
    const target = 'a'.repeat(40);
    const event = {
      version: 1,
      request_id: pin.request_id,
      attempt_id: pin.attempt_id,
      lane: pin.lane,
      stage: 'review',
      condition: 'decision',
      target,
      cause: 'intent_conflict',
      owner_verified: true,
      observed: true,
      authorized: true,
      incompatible: true,
      loss: 'coverage',
      evidence: ['spec', 'revision']
    };
    const attempt = {
      status: 'waiting',
      attempt_id: pin.attempt_id,
      claim_actor: 'owner',
      worker_decision: pin,
      head_oid: target
    };
    const stop = decideWorkerStop(attempt, 'no_progress', home);
    expect(stop.action).toBe('wait');
    const since = Date.now() - 1;
    const waiting = {
      ...attempt,
      worker_decision: { ...pin, owner: 'owner', outcome: stop, at: since }
    };
    expect(workerRecoveryReady(waiting, home, target)).toBe(false);
    const command = [process.execPath, '-e', 'console.log("available")'];
    const check = spawnSync(command[0], command.slice(1), { cwd: home });
    const recovery = {
      request_id: pin.request_id,
      attempt_id: pin.attempt_id,
      since,
      target,
      command,
      stage: stop.stage,
      evidence: stop.evidence,
      condition: stop.condition,
      capture: 'health',
      exit: check.status,
      sha256: createHash('sha256').update(check.stdout).digest('hex')
    };
    savePrivate(file, { recovery });
    expect(workerRecoveryReady(waiting, home, target)).toBe(false);
    fs.writeFileSync(file + '.probe-health', check.stdout, { mode: 0o600 });
    expect(workerRecoveryReady(waiting, home, target)).toBe(true);
    expect(workerRecoveryReady(waiting, home, 'b'.repeat(40))).toBe(false);
    savePrivate(file, event);
    expect(pendingWorkerConflict(waiting, home)).toBe(true);
    const issued = decideWorkerStop(attempt, 'no_progress', home);
    const recovered = decideWorkerStop(attempt, 'no_progress', home);
    const paused = {
      ...attempt,
      worker_decision: { ...pin, outcome: recovered, owner: 'owner' }
    };

    expect(recovered).toMatchObject({
      action: 'ask',
      question_id: issued.question_id
    });
    expect(claimDecisionNotice(pin, recovered, home)).toBe(true);
    expect(pendingWorkerConflict(paused, home)).toBe(false);
    expect(claimDecisionNotice(pin, recovered, home)).toBe(false);
    savePrivate(file, {
      ...event,
      answer: {
        question_id: issued.question_id,
        target,
        answer_ref: 'user-message',
        source: 'user',
        reviewed: true
      }
    });
    expect(
      workerAnswer({ ...paused, status: 'paused' }, home, target)
    ).toBeNull();
    expect(
      workerAnswer({ ...paused, claim_actor: 'new-owner' }, home, target)
    ).toBeNull();
    expect(workerAnswer(paused, home, 'b'.repeat(40))).toBeNull();
    expect(workerAnswer(paused, home, target)).toMatchObject({
      action: 'resume'
    });
  }
);

test.skipIf(!rounds_supported).each(['intent_conflict', 'adr_conflict'])(
  'decision_once reserves one %s and only consumes a verified current answer',
  async (cause) => {
    const { home } = await isolated('beads-ui', INSTALLED);
    const { negotiateWorkerDecision, workerDecision } =
      await import('./work-recovery-policy.js');
    const installed = path.join(home, '.codex', 'skills', 'workflow');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.symlinkSync(path.dirname(WORKFLOW), installed);
    const pin = await negotiateWorkerDecision({
      home,
      repo: path.resolve(import.meta.dirname, '../..'),
      runner: 'codex',
      attempt_id: 'attempt-1',
      lane: 'headless'
    });
    const event = {
      stage: 'review',
      condition: 'decision',
      target: 'head',
      cause,
      owner_verified: true,
      authorized: true,
      observed: true,
      incompatible: true,
      loss: 'acceptance',
      evidence: ['request', 'spec'],
      adr_id: 'UI-test',
      current_adr: true
    };

    const ask = workerDecision(pin, event, home);
    const reply = {
      ...event,
      answer: {
        question_id: ask.question_id,
        target: 'head',
        answer_ref: 'reply',
        source: 'user',
        reviewed: true
      }
    };
    const outcomes = [
      ask,
      workerDecision(pin, event, home),
      workerDecision(pin, { ...reply, paused: true }, home),
      workerDecision(pin, { ...reply, target: 'changed' }, home),
      workerDecision(pin, reply, home),
      workerDecision(pin, reply, home)
    ];

    expect(outcomes.map((item) => item.action)).toEqual([
      'ask',
      'hold',
      'hold',
      'hold',
      'resume',
      'hold'
    ]);
  }
);

test.skipIf(!rounds_supported).each(['headless', 'session'])(
  'worker_decision_roundtrip executes each confirmed %s round once through the installed host',
  async (lane) => {
    const { home, repo, env, git, host, quick, tip } = await isolated(
      'beads-ui',
      INSTALLED
    );
    const shared = lane === 'headless';
    git('checkout', '-b', 'worker');
    fs.writeFileSync(path.join(repo, 'original'), 'preserved');
    git('add', 'original');
    git('commit', '-m', 'original change');
    const request = {
      ...quick(7),
      route: 'check',
      stage: 'pre-handoff',
      attempt_id: 'attempt-' + lane,
      bead_id: 'UI-7',
      obligation: 'automatic'
    };
    const command = ['vitest', 'run'];
    const approved = shared
      ? command
      : [process.execPath, RUNNER, 'managed-child', ...command];
    const worker = {
      ...env,
      BDUI_ATTEMPT_ID: request.attempt_id,
      WORKFLOW_BEAD_ID: request.bead_id,
      BDUI_WORKER_DECISION: '1'
    };
    const approval = path.join(home, 'approval.json');
    fs.writeFileSync(
      approval,
      JSON.stringify({
        approval_id: 'private',
        approved: true,
        paths: ['checks/'],
        progress_version: 1,
        request,
        command: approved
      }),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      path.join(home, 'bin', 'vitest'),
      [
        '#!/bin/sh',
        'set -eu',
        'echo start >> "$HOME/events"',
        'n=$(grep -c start "$HOME/events")',
        'echo "round-$n"',
        'echo end >> "$HOME/events"',
        'test "$n" -ge 4'
      ].join('\n')
    );
    /**
     * @param {string} [option]
     * @param {any} [input]
     */
    function helper(option = '', input = null) {
      const args = [REPAIR, '--approval', approval];
      if (option) {
        const file = path.join(home, option + '.json');
        fs.writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
        args.push(option, file);
      }
      const result = spawnSync('python3', args, {
        cwd: repo,
        env: worker,
        encoding: 'utf8',
        timeout: 15000
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    }
    /**
     * @param {string} name
     * @param {string} text
     */
    function capture(name, text) {
      const file = path.join(home, name);
      fs.writeFileSync(file, text, { mode: 0o600 });
      return {
        capture: file,
        sha256: createHash('sha256').update(text).digest('hex')
      };
    }
    let receipt = helper();
    const ticket = receipt.ticket;
    /** @type {string[]} */
    const originals = [];
    for (let i = 1; i <= 4; i++) {
      expect(receipt).toMatchObject({ action: 'run', ticket, generation: i });
      const descriptor = JSON.parse(fs.readFileSync(receipt.file, 'utf8'));
      const launch = () =>
        spawnSync(process.execPath, [RUNNER, 'test', ...command], {
          cwd: repo,
          env: { ...worker, VERIFICATION_QUEUE_FILE: receipt.file },
          encoding: 'utf8',
          timeout: 20000
        });
      const run = launch();
      expect(run.status, run.stderr).toBe(i === 4 ? 0 : 1);
      expect(launch().status).toBe(run.status);
      const result = await host.call('result', {
        ...descriptor,
        include_shared: shared
      });
      expect(result).toMatchObject({
        ticket,
        worker_round: i,
        attempts: shared ? 0 : i,
        used_attempts: i,
        attempt_limit: null
      });
      expect(result.previous).toHaveLength(i - 1);
      const item = i === 2 ? 'B' : 'A';
      const evidence = {
        ticket,
        generation: i,
        candidate: descriptor.candidate,
        command: approved,
        exit: run.status,
        ...capture('full-' + i, run.stdout),
        failed_items: [item],
        causes: { [item]: item }
      };
      originals.push(evidence.sha256);
      receipt = helper('--result', evidence);
      if (i === 4) {
        break;
      }
      expect(receipt.action).toBe('failed');
      /** @type {string[]} */
      const paths = [];
      if (i === 2) {
        git('checkout', 'main');
        fs.writeFileSync(path.join(repo, 'baseline'), 'fixed');
        git('add', 'baseline');
        git('commit', '-m', 'base repair');
        git('push', 'origin', 'HEAD:main');
        git('checkout', 'worker');
        git('merge', '--no-edit', 'main');
        fs.mkdirSync(path.join(repo, 'checks'));
        paths.push('checks/cancellation');
        fs.writeFileSync(path.join(repo, paths[0]), 'fixed');
        git('add', paths[0]);
        git('commit', '-m', 'repair');
      }
      const candidate = git('rev-parse', 'HEAD');
      const relatedCheck = (/** @type {string[]} */ items) => {
        const command = [
          process.execPath,
          '-e',
          [
            "const fs=require('node:fs')",
            "if(fs.readFileSync('original','utf8')!=='preserved') process.exit(1)",
            "if(process.argv.includes('B')&&['baseline','checks/cancellation'].some(p=>fs.readFileSync(p,'utf8')!=='fixed')) process.exit(1)",
            "console.log(process.argv.slice(1).join(','))"
          ].join(';'),
          ...items
        ];
        const result = spawnSync(command[0], command.slice(1), {
          cwd: repo,
          env: worker,
          encoding: 'utf8'
        });
        expect(result.status, result.stderr).toBe(0);
        return {
          candidate,
          command,
          items,
          exit: result.status,
          ...capture('related-' + i + '-' + items.join(''), result.stdout)
        };
      };
      const related = relatedCheck([item]);
      const proof = {
        ticket,
        generation: i,
        failure_sha256: evidence.sha256,
        cause: evidence.causes,
        fix: 'service',
        candidate,
        base_sha: tip(),
        changed_paths: paths,
        affected_items: [item],
        related: [related],
        recovery: { before: evidence.sha256, after: related.sha256 }
      };
      if (i === 3) {
        expect(helper('--repair', proof)).toMatchObject({
          action: 'wait',
          reason: 'no_progress'
        });
        expect(helper().action).toBe('wait');
        proof.related = [relatedCheck(['A', 'B'])];
        proof.recovery.after = proof.related[0].sha256;
      }
      receipt = helper('--repair', proof);
    }

    expect(receipt).toMatchObject({ action: 'passed', ticket, generation: 4 });
    expect(new Set(originals).size).toBe(4);
    expect(fs.readFileSync(path.join(home, 'events'), 'utf8')).toBe(
      'start\nend\n'.repeat(4)
    );
  },
  90000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'admits only a new head or manual authority after a confirmed PR rejection',
  async () => {
    const { turns, host, candidate, git } = await isolated();
    const initial = { ...candidate(1), manual_key: 'click-1' };
    const first = await turns.acquire(initial);
    await first.begin();
    await expect(turns.acquire(initial)).rejects.toThrow(
      'observation required'
    );
    await first.observe('absent');
    await expect(turns.acquire(initial)).rejects.toThrow(
      'observation required'
    );
    await expect(turns.acquire(candidate(1))).rejects.toThrow(
      'observation required'
    );
    const renewed = await turns.acquire({ ...initial, manual_key: 'click-2' });
    await renewed.begin();
    await renewed.observe('absent');
    await expect(turns.acquire(initial)).rejects.toThrow(
      'observation required'
    );
    git('commit', '--allow-empty', '-m', 'resolve conflict');
    const next = await turns.acquire(candidate(1));

    expect(
      new Set([first, renewed, next].map((turn) => turn.token.request_id)).size
    ).toBe(3);
    expect(await host.call('status', first.token)).toMatchObject({
      state: 'paused',
      attempts: 1,
      reason: 'not_landed'
    });
    await next.release();
  },
  30000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'replaces a failed automatic source only for a new request and keeps the original spent across retargets',
  async () => {
    const { home, quick, check, git } = await isolated();
    fs.writeFileSync(
      path.join(home, 'bin', 'vitest'),
      '#!/bin/sh\necho run >> "$HOME/runs"\n[ -f "$HOME/fixed" ] || exit 3\n'
    );
    const first = { ...quick(1), obligation: 'automatic' };
    expect(check(first)).toBe(3);
    fs.writeFileSync(path.join(home, 'fixed'), '');
    const next = { ...quick(2), obligation: 'automatic' };
    const fresh = check(next);
    git('commit', '--allow-empty', '-m', 'new base');
    const replay = check({
      ...first,
      candidate: quick(3).candidate,
      previous_candidate: first.candidate,
      approved: true
    });

    expect(fresh).toBe(0);
    expect(replay).toBe(125);
    expect(fs.readFileSync(path.join(home, 'runs'), 'utf8')).toBe('run\nrun\n');
  },
  30000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'retargets a failed candidate only with approval and the originally remaining attempt',
  async () => {
    const { home, host, quick, check, git } = await isolated();
    fs.writeFileSync(
      path.join(home, 'bin', 'vitest'),
      '#!/bin/sh\necho run >> "$HOME/runs"\n[ -f "$HOME/fixed" ] || exit 3\n'
    );
    const first = { ...quick(4), attempt_limit: 2 };
    expect(check(first)).toBe(3);
    git('commit', '--allow-empty', '-m', 'fix');
    fs.writeFileSync(path.join(home, 'fixed'), '');
    const next = {
      ...first,
      candidate: quick(4).candidate,
      previous_candidate: first.candidate
    };
    expect(check(next)).toBe(125);
    const result = check({ ...next, approved: true });

    expect(result).toBe(0);
    expect(await host.call('result', next)).toMatchObject({
      state: 'finished',
      exit: 0,
      attempts: 2,
      attempt_limit: 2,
      previous: [expect.objectContaining({ exit: 3 })]
    });
    expect(fs.readFileSync(path.join(home, 'runs'), 'utf8')).toBe('run\nrun\n');
  },
  30000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'records a confirmed timeout when a Vitest process and its child ignore TERM',
  async () => {
    const { home, host, quick, check } = await isolated();
    fs.writeFileSync(
      path.join(home, 'bin', 'vitest'),
      '#!/bin/sh\ntrap "" TERM\nsleep 15 &\necho $! > "$HOME/stubborn"\nwait\n'
    );
    const clock = path.join(home, 'clock.mjs');
    fs.writeFileSync(
      clock,
      'const original=globalThis.setTimeout;globalThis.setTimeout=(fn,ms,...args)=>original(fn,ms===300000?500:ms,...args);'
    );
    const request = quick(7);
    const result = check(request, {
      NODE_OPTIONS: '--import=' + pathToFileURL(clock).href
    });

    expect(result).toBe(124);
    expect(await host.call('result', request)).toMatchObject({
      state: 'finished',
      exit: 124,
      attempts: 1,
      child_live: false
    });
    expect(fs.readFileSync(path.join(home, 'stubborn'), 'utf8')).toMatch(
      /^\d+/
    );
  },
  25000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'cancels a real accepted foreground handoff after the Worker has persisted its pause',
  async () => {
    const { env, home, repo, host, quick } = await isolated();
    const { inspectHandoffs, hasVerificationOffer } =
      await import('./verification-handoff.js');
    const { inspectProcess } = await import('./process-controller.js');
    vi.stubEnv('HOME', home);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const runner = path.resolve(
      import.meta.dirname,
      '../../scripts/run-verification.js'
    );
    const request = {
      ...quick(1),
      route: 'check',
      stage: 'pre-handoff',
      owner: 'worker',
      attempt_id: 'worker',
      bead_id: 'UI-1',
      handoff: true
    };
    const file = path.join(home, 'request');
    fs.writeFileSync(
      path.join(home, 'bin', 'vitest'),
      '#!/bin/sh\ntouch "$HOME/started"\nwhile [ ! -f "$HOME/stop" ];do sleep 0.1;done\n'
    );
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
    const request=JSON.parse(process.argv[1]);
    request.owner_pid=process.pid;
    require('fs').writeFileSync(process.env.VERIFICATION_QUEUE_FILE,JSON.stringify(request),{mode:0o600});
    const ran=require('child_process').spawnSync(process.execPath,[process.argv[2],'test','vitest','run'],{stdio:'inherit'});
    process.exit(ran.status??125)
  `,
        JSON.stringify(request),
        runner
      ],
      {
        cwd: repo,
        detached: true,
        env: {
          ...env,
          VERIFICATION_QUEUE_FILE: file,
          BDUI_ATTEMPT_ID: 'worker',
          WORKFLOW_REPO_ROOT: repo,
          WORKFLOW_BEAD_ID: 'UI-1'
        }
      }
    );
    onTestFinished(async () => {
      fs.writeFileSync(path.join(home, 'stop'), '');
      const { digest, savePrivate } = await import('./verification-queue.js');
      savePrivate(
        path.join(host.directory, digest(request.request_id) + '.json.resume'),
        { phase: 'aborted' },
        true
      );
      await vi.waitFor(() => expect(child.exitCode).not.toBeNull(), {
        timeout: 5000
      });
    });
    await vi.waitFor(
      () => expect(fs.existsSync(path.join(home, 'started'))).toBe(true),
      { timeout: 12000 }
    );
    const identity = inspectProcess(Number(child.pid));
    const attempt = {
      repo,
      status: 'running',
      attempt_id: 'worker',
      bead_id: 'UI-1',
      process_identity: {
        pid: child.pid,
        pgid: identity.pgid,
        started_at: identity.started_at
      }
    };
    const attempted = { worker: attempt };
    const inspect = () =>
      inspectHandoffs(
        repo,
        attempted,
        async () => ({ ok: true, path: repo }),
        () => attempt.status === 'running',
        () => {}
      );
    expect(await inspect()).toMatchObject([{ phase: 'running' }]);
    expect(await inspect()).toMatchObject([{ phase: 'running' }]);
    const { checksForDisplay } = await import('./verification-display.js');
    const check = checksForDisplay(repo, Date.now())?.get('UI-1');
    expect(check).toMatchObject({ phase: 'running', handed_off: true });
    expect(JSON.stringify(check)).not.toContain(request.request_id);

    attempt.status = 'paused';
    expect(hasVerificationOffer(attempted)).toBe(true);
    expect(await inspect()).toEqual([]);
    await vi.waitFor(() => expect(child.exitCode).toBe(125), {
      timeout: 12000
    });

    expect(await host.call('status', request)).toMatchObject({
      state: 'cancelled',
      attempts: 1,
      child_live: false
    });
  },
  30000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'resolves an accepted write with a lost reply without spending a second attempt',
  async () => {
    const { home, turns, host, candidate, quick } = await isolated();
    const wrapper = path.join(home, 'bin', 'verification-resources');
    fs.unlinkSync(wrapper);
    fs.writeFileSync(
      wrapper,
      '#!/bin/sh\nif [ "$2" = begin-write ];then "' +
        PROVIDER +
        '" "$@" >/dev/null;exit 125;fi\nexec "' +
        PROVIDER +
        '" "$@"\n',
      { mode: 0o700 }
    );
    const turn = await turns.acquire(candidate(1));

    await expect(turn.begin()).rejects.toThrow();
    const pending = await host.call('status', turn.token);
    expect(pending).toMatchObject({
      state: 'paused',
      reason: 'not_landed',
      attempts: 1
    });
    const next = quick(2);
    await host.call('submit', next);

    expect(await host.call('claim', next)).toMatchObject({ state: 'held' });
  },
  20000
);

/**
 * Return both real status snapshots in a fixed order. The supervisor
 * reconciles the exit before the remaining consumer gets its snapshot.
 *
 * @param {string} program
 */
function orderExitReaders(program) {
  fs.unlinkSync(program);
  fs.writeFileSync(
    program,
    `#!/usr/bin/env python3
import json, os, pathlib, sys, time
provider = ${JSON.stringify(PROVIDER)}
if sys.argv[1:3] != ['queue', 'status']:
    os.execv(provider, [provider, *sys.argv[1:]])
sys.path.insert(0, ${JSON.stringify(PROVIDER_RUNTIME)})
from shell.lib.verification_resources import queue
request = json.load(sys.stdin)
home = pathlib.Path.home()
def status():
    return queue.exchange('status', request)
def wait(ready):
    until = time.monotonic() + 5
    while not ready():
        if time.monotonic() >= until:
            raise TimeoutError('exit reader did not advance')
        time.sleep(.02)
result = status()
if request.get('obligation') == 'shared-execution':
    supervisor = os.getppid() == request['owner_pid']
    if not supervisor and result['state'] == 'running':
        (home / 'observing').touch()
    if result.get('reason') == 'child_live':
        (home / 'reap').touch()
        wait(lambda: not status()['child_live'])
        result = status()
        if supervisor:
            wait((home / 'snapshot').exists)
        else:
            (home / 'snapshot').touch()
            wait(lambda: status()['state'] == 'finished')
print(json.dumps(result))
`,
    { mode: 0o700 }
  );
}

/** @param {boolean} concurrent */
async function startSharedCheck(concurrent) {
  const { home, repo, env, host, quick } = await isolated();
  const runner = path.resolve(
    import.meta.dirname,
    '../../scripts/run-verification.js'
  );
  if (concurrent) {
    orderExitReaders(host.path);
  }
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    `#!/bin/sh
trap 'exit 1' TERM
echo "$$" > "$HOME/check-pid"
echo run >> "$HOME/started"
while [ -d "$HOME" ] && [ ! -f "$HOME/go" ]; do sleep 0.1; done
` +
      // Leave a descendant in the group until the provider records leader exit.
      (concurrent
        ? '(while [ -d "$HOME" ] && [ ! -f "$HOME/reap" ]; do sleep 0.1; done) >/dev/null 2>&1 3>&- &\n'
        : '')
  );
  /** @param {number} n */
  function launch(n) {
    const request = {
      ...quick(n),
      route: 'check',
      stage: 'pre-handoff',
      obligation: 'automatic'
    };
    const file = path.join(home, 'request-' + n);
    fs.writeFileSync(file, JSON.stringify(request), { mode: 0o600 });
    const child = spawn(process.execPath, [runner, 'test', 'vitest', 'run'], {
      cwd: repo,
      env: { ...env, VERIFICATION_QUEUE_FILE: file }
    });
    return { request, child };
  }
  const first = launch(1);
  onTestFinished(() => {
    fs.writeFileSync(path.join(home, 'go'), '');
    fs.writeFileSync(path.join(home, 'reap'), '');
  });
  await vi.waitFor(
    () => expect(fs.existsSync(path.join(home, 'started'))).toBe(true),
    { timeout: 10000 }
  );
  const second = launch(2);
  if (concurrent) {
    await vi.waitFor(
      () => expect(fs.existsSync(path.join(home, 'observing'))).toBe(true),
      { timeout: 10000 }
    );
  }
  await vi.waitFor(
    async () =>
      expect(await host.call('status', second.request)).toMatchObject({
        state: 'waiting'
      }),
    { timeout: 10000, interval: 250 }
  );
  return { home, host, first, second };
}

test.skipIf(!fs.existsSync(PROVIDER)).each(['normal', 'concurrent reconcile'])(
  'keeps a shared execution alive when the first consumer cancels (%s)',
  async (mode) => {
    const concurrent = mode === 'concurrent reconcile';
    const { home, host, first, second } = await startSharedCheck(concurrent);

    await host.call('cancel', first.request);
    fs.writeFileSync(path.join(home, 'go'), '');
    await vi.waitFor(
      () =>
        expect([first.child.exitCode, second.child.exitCode]).toEqual([125, 0]),
      { timeout: 10000 }
    );

    expect(fs.readFileSync(path.join(home, 'started'), 'utf8')).toBe('run\n');
    if (concurrent) {
      expect(fs.existsSync(path.join(home, 'snapshot'))).toBe(true);
    }
  },
  35000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'stops a shared execution when both consumers cancel',
  async () => {
    const { inspectProcess, processGroupAlive } =
      await import('./process-controller.js');
    const { home, host, first, second } = await startSharedCheck(false);
    const pid = Number(fs.readFileSync(path.join(home, 'check-pid'), 'utf8'));
    const { pgid } = inspectProcess(pid);
    if (!pgid) {
      throw new Error('shared check has no observable process group');
    }

    await host.call('cancel', first.request);
    await host.call('cancel', second.request);

    // The provider can kill remaining group members before a TERM trap writes.
    await vi.waitFor(
      () => {
        expect([first.child.exitCode, second.child.exitCode]).toEqual([
          125, 125
        ]);
        expect(processGroupAlive(pgid)).toBe(false);
      },
      { timeout: 10000 }
    );
    expect(fs.readFileSync(path.join(home, 'started'), 'utf8')).toBe('run\n');
  },
  35000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'orders six local changes from a single base across direct and PR owners',
  async () => {
    const { env, home, repo, git, host, turns, tip, candidate, quick } =
      await isolated();
    const base = tip();
    const heads = Array.from({ length: 6 }, (_, i) => {
      git('checkout', '-b', 'change-' + i, base);
      fs.writeFileSync(path.join(repo, 'change-' + i), 'ok');
      git('add', '.');
      git('commit', '-m', 'change ' + i);
      return git('rev-parse', 'HEAD');
    });
    /** @type {string[]} */
    const starts = [];
    const landed = [base];
    const runner = path.resolve(
      import.meta.dirname,
      '../../scripts/run-verification.js'
    );
    /** @type {{wait_ms:number,run_ms:number}[]} */
    const samples = [];
    /** @type {typeof samples} */
    const earlier = [];
    /**
     * @param {any} check
     * @param {typeof samples} history
     */
    async function runCheck(check, history) {
      const file = path.join(home, 'request-' + check.request_id);
      fs.writeFileSync(file, JSON.stringify(check), { mode: 0o600 });
      const result = execFileSync(
        process.execPath,
        [runner, 'test', 'vitest', 'run', '--maxWorkers=1'],
        {
          cwd: repo,
          env: { ...env, VERIFICATION_QUEUE_FILE: file },
          encoding: 'utf8',
          timeout: 15000
        }
      );
      const confirmed = await host.call('result', check);
      expect(confirmed).toMatchObject({
        state: 'finished',
        exit: 0,
        attempts: 1
      });
      history.push({
        wait_ms: confirmed.started_ms - confirmed.accepted_ms,
        run_ms: confirmed.finished_ms - confirmed.started_ms
      });
      return result.trim();
    }
    /** @param {string} id */
    async function shortStart(id) {
      const check = {
        ...quick(50),
        route: 'check',
        stage: 'focused',
        request_id: id,
        scope: 'short'
      };
      const file = path.join(home, id);
      fs.writeFileSync(file, JSON.stringify(check), { mode: 0o600 });
      execFileSync(
        host.path,
        [
          'run',
          '--workspace',
          'beads-ui',
          '--kind',
          'test',
          '--request-id',
          id,
          '--run-id',
          id,
          '--requested',
          '1',
          '--queue-file',
          file,
          '--',
          'git',
          'diff',
          '--exit-code'
        ],
        { env, cwd: repo }
      );
      const status = await host.call('result', check);
      return status.started_ms - status.accepted_ms;
    }
    const before = Date.now();
    const first_short = await shortStart('old-short');
    /** @type {Map<number,string>} */
    const premature = new Map();
    for (const [i, head] of heads.entries()) {
      if (i === 3) {
        continue;
      }
      git('checkout', '--detach', head);
      premature.set(
        i,
        await runCheck(
          { ...quick(100 + i), route: 'check', stage: 'pre-handoff' },
          earlier
        )
      );
    }
    let stale = 0;
    git('checkout', '-b', 'unsequenced', base);
    for (const [i, head] of heads.entries()) {
      const current = git('rev-parse', 'HEAD');
      git('cherry-pick', head);
      if (i !== 3 && current !== premature.get(i)) {
        stale++;
        await runCheck(
          { ...quick(200 + i), route: 'check', stage: 'pre-handoff' },
          earlier
        );
      }
      git('push', 'origin', 'HEAD:unsequenced');
    }
    const elapsed = Date.now() - before;
    const started = Date.now();
    const second_short = await shortStart('new-short');
    git('checkout', 'main');
    for (const [i, head] of heads.entries()) {
      git('cherry-pick', head);
      const direct = quick(i);
      if (i % 2 === 0) {
        await host.call('submit', direct);
        const held = await host.call('claim', direct);
        const token = { ...direct, fence: held.fence };
        const next = { ...quick(900 + i), route: 'pr' };
        await host.call('submit', next);
        expect(await host.call('claim', next)).toMatchObject({
          state: 'waiting',
          ahead: 1
        });
        await host.call('yield', next);
        const check = {
          ...direct,
          route: 'check',
          stage: 'pre-handoff',
          request_id: 'test-' + i,
          turn: token
        };
        starts.push(await runCheck(check, samples));
        execFileSync(
          'python3',
          [
            '-c',
            `import json,sys
sys.path.insert(0,sys.argv[1])
from shell.lib.verification_resources import queue
queue.exchange('begin-write',json.load(sys.stdin),internal=True)`,
            PROVIDER_RUNTIME
          ],
          { cwd: repo, env, input: JSON.stringify(token) }
        );
        git('push', 'origin', 'HEAD:main');
        await host.call('observe', { ...token, observation: 'included' });
      } else {
        const turn = await turns.acquire(candidate(i));
        if (i !== 3) {
          starts.push(
            await runCheck(
              {
                ...turn.token,
                route: 'check',
                stage: 'pre-handoff',
                request_id: 'pr-check-' + i,
                turn: { ...turn.token, head: turn.token.head_sha }
              },
              samples
            )
          );
        }
        await turn.begin();
        git('push', 'origin', 'HEAD:main');
        await turn.observe('included');
        await turn.release();
      }
      landed.push(tip());
    }

    expect(starts).toEqual([
      landed[0],
      landed[1],
      landed[2],
      landed[4],
      landed[5]
    ]);
    expect(new Set(landed).size).toBe(7);
    expect(samples.every((row) => row.wait_ms >= 0 && row.run_ms >= 0)).toBe(
      true
    );
    expect(stale).toBe(4);
    expect(samples).toHaveLength(5);
    console.info(
      'isolated delivery',
      JSON.stringify({
        early: {
          elapsed_ms: elapsed,
          first_short_ms: first_short,
          samples: earlier,
          stale
        },
        sequenced: {
          elapsed_ms: Date.now() - started,
          first_short_ms: second_short,
          samples,
          stale: 0
        },
        requested: 1,
        excluded: 1,
        carried: 'same first base only'
      })
    );
  },
  60000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'fences a yielded writer and observes an unresolved write after coordinator restart',
  async () => {
    const { repo, host, turns, candidate, quick } = await isolated();
    const { createLandingTurns } = await import('./verification-turns.js');
    const first = await turns.acquire(candidate(1));
    await first.release();
    const second = await turns.acquire(candidate(2));
    await expect(first.begin()).rejects.toThrow();
    await second.begin();
    await second.observe('unknown');
    await second.release();
    const direct = quick(3);
    await host.call('submit', direct);
    expect(await host.call('claim', direct)).toMatchObject({
      state: 'waiting',
      ahead: 1
    });
    const other = { ...quick(4), branch: 'other' };
    await host.call('submit', other);
    expect(await host.call('claim', other)).toMatchObject({ state: 'held' });
    const restarted = createLandingTurns(repo, host);

    await restarted.included(
      candidate(2).pr_url,
      candidate(2).head_sha,
      'main'
    );

    expect(await host.call('claim', direct)).toMatchObject({ state: 'held' });
  },
  30000
);

test.skipIf(!fs.existsSync(PROVIDER)).each([
  { command: 'whose exit was recorded', exit: { at: 1, reason: null } },
  { command: 'that ended after its server stopped', exit: null }
])(
  'gives the branch to another PR after a restart once a draft kept a command $command from landing (UI-yvny §4)',
  async ({ exit }) => {
    const { home, repo, host, turns, candidate } = await isolated();
    const { createLandingTurns, createSendConfirmation } =
      await import('./verification-turns.js');
    const { createQueueStore } = await import('./queue-store.js');
    const open = () =>
      createQueueStore({ filePathFor: () => path.join(home, 'queue.json') });
    const first = candidate(1);
    const turn = await turns.acquire(first);
    await turn.begin();
    open().recordMergeSend(repo, {
      request_id: 'request-1',
      bead_id: first.bead_id,
      pr_url: first.pr_url,
      head_sha: first.head_sha,
      target_base: 'main',
      turn_id: turn.token.request_id,
      sent_at: Date.now(),
      deadline_at: Date.now() + 60000,
      process: { pid: Number(spawnSync('true').pid), started_at: 1 },
      exit
    });
    turn.sending();
    await turn.observe('unknown');
    await turn.release();
    const pr = /** @type {any} */ ({
      number: 1,
      url: first.pr_url,
      state: 'OPEN',
      head_sha: first.head_sha,
      base_ref: 'main',
      is_draft: true
    });
    const restarted = createLandingTurns(repo, host);

    await createSendConfirmation({
      workspace: repo,
      store: open(),
      turns: restarted
    }).confirm({
      bead_id: first.bead_id,
      pr,
      number: 1,
      read_at: Date.now(),
      gh: { prDetail: async () => ({ state: 'ok', data: pr }) }
    });

    const second = await restarted.acquire(candidate(2));
    expect(await second.current()).toBe(true);
  },
  30000
);

test.skipIf(!fs.existsSync(PROVIDER))(
  'keeps a moved base and a confirmed rejection separate from a lost write',
  async () => {
    const { git, host, turns, candidate, quick } = await isolated();
    const first = candidate(1);
    const held = await turns.acquire(first);
    git('commit', '--allow-empty', '-m', 'external');
    git('push', 'origin', 'HEAD:main');
    await expect(held.begin()).rejects.toThrow('base moved');
    await held.release();
    const resumed = await turns.acquire({
      ...first,
      base_sha: candidate(1).base_sha
    });
    expect(resumed.token.request_id).toBe(held.token.request_id);
    expect(resumed.token.fence).toBeGreaterThan(held.token.fence);
    await resumed.begin();
    await resumed.observe('absent');
    const direct = quick(3);
    await host.call('submit', direct);

    expect(await host.call('claim', direct)).toMatchObject({ state: 'held' });
    await expect(
      turns.acquire({ ...first, base_sha: direct.base_sha })
    ).rejects.toThrow('observation required');
  },
  30000
);

const VITEST = path.resolve(
  import.meta.dirname,
  '../../node_modules/vitest/vitest.mjs'
);

/**
 * Replace the fake tool with one planned outcome per execution.
 *
 * @param {string} home
 * @param {string} repo
 * @param {Array<{exit?:number,states?:Record<string,string>,run?:string}>} plan
 */
function planVitest(home, repo, plan) {
  fs.writeFileSync(
    path.join(home, 'plan.json'),
    JSON.stringify(
      plan.map(({ states, ...step }) => ({
        ...step,
        record: states && {
          version: 1,
          reason: Object.values(states).includes('failed')
            ? 'failed'
            : 'passed',
          total: Object.keys(states).length,
          errors: 0,
          modules: Object.entries(states).map(([file, state]) => ({
            file: path.join(repo, file),
            project: '',
            state
          }))
        }
      }))
    )
  );
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const {HOME, VERIFICATION_MODULES_FILE: file} = process.env;
fs.appendFileSync(HOME+'/runs', 'run\\n');
const index = fs.readFileSync(HOME+'/runs','utf8').trim().split('\\n').length - 1;
const step = JSON.parse(fs.readFileSync(HOME+'/plan.json','utf8'))[index];
if (step.record && file) fs.writeFileSync(file, JSON.stringify(step.record), {mode:0o600});
process.exitCode = step.exit;
if (step.run) new Function('fs', 'HOME', step.run)(fs, HOME);
`,
    { mode: 0o700 }
  );
}

/** @param {string} home */
function runCount(home) {
  const file = path.join(home, 'runs');
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').length
    : 0;
}

test.each(['unchanged', 'recheck', 'alone'])(
  'settles the reserved Vitest batches with the installed allocator (%s)',
  async (scenario) => {
    const { home, repo, host, quick, check, env } = await isolated(
      'beads-ui',
      INSTALLED
    );
    execFileSync(INSTALLED, ['simulate', '--mode', 'shared', '--json'], {
      env
    });
    frontHost(
      home,
      `
if sys.argv[1] == 'allocation':
    data = sys.stdin.buffer.read()
    with (home/'reports').open('ab') as f:
        f.write(data + b'\\n')
    with (home/'input').open('w+b') as f:
        f.write(data)
        f.seek(0)
        os.dup2(f.fileno(), 0)
`
    );
    fs.writeFileSync(
      path.join(home, 'bin', 'vitest'),
      '#!/bin/sh\necho "$@" >> "$HOME/runs"\nexec "' +
        process.execPath +
        '" "' +
        VITEST +
        '" "$@"\n'
    );
    fs.mkdirSync(path.join(repo, 'node_modules'));
    fs.writeFileSync(
      path.join(repo, 'vitest.config.mjs'),
      "export default {test:{globals:true,env:{ALONE:String(process.argv.some(arg=>arg.endsWith('.test.js')))}}};"
    );
    fs.writeFileSync(path.join(repo, 'a.test.js'), "test('passes',()=>{});");
    const action = {
      unchanged: '',
      recheck:
        "const file = process.env.HOME+'/bin/vitest'; if (!fs.readFileSync(file,'utf8').endsWith('# changed\\n')) fs.appendFileSync(file,'# changed\\n');",
      alone: "expect(process.env.ALONE).toBe('true');"
    }[scenario];
    fs.writeFileSync(
      path.join(repo, 'b.test.js'),
      "import fs from 'node:fs'; test('checks',()=>{" + action + '});'
    );

    const exit = check(
      { ...quick(1), obligation: 'automatic' },
      { VITEST_MAX_WORKERS: '2' }
    );

    expect(
      exit,
      JSON.stringify({
        runs: runCount(home),
        records: exitRecords(host.directory)
      })
    ).toBe(0);
    const reports = fs
      .readFileSync(path.join(home, 'reports'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(reports[0].pending).toHaveLength(4);
    expect(reports[0].pending).toEqual(
      expect.arrayContaining(['recheck', 'alone'])
    );
    expect(reports.at(-1)).toMatchObject({ running: [], pending: [] });
    expect(
      reports.every((row, i) => row.seq === i + 1 && row.running.length <= 2)
    ).toBe(true);
    const batches = reports.filter((row) =>
      row.running.some((/** @type {string} */ name) =>
        ['recheck', 'alone'].includes(name)
      )
    );
    expect(batches.map((row) => row.running)).toEqual(
      scenario === 'unchanged' ? [] : [[scenario]]
    );
    const runs = fs
      .readFileSync(path.join(home, 'runs'), 'utf8')
      .trim()
      .split('\n');
    expect(runs).toHaveLength(scenario === 'unchanged' ? 1 : 2);
    if (runs.length === 2) {
      expect(runs[1]).toContain('--maxWorkers=1');
    }
    expect(await executed(host)).toMatchObject({
      state: 'finished',
      attempts: 1,
      exit: 0
    });
    expect(exitRecords(host.directory)).toEqual([
      expect.objectContaining({ runs: scenario === 'recheck' ? 2 : 1, exit: 0 })
    ]);
  },
  30000
);

/**
 * Keep every seat of the installed host taken until the caller frees them, and
 * end the shared wait for one after a moment instead of a day.
 *
 * @param {string} home
 */
function takeSeats(home) {
  const installed = verifiedProvider([INSTALLED]);
  const program = path.join(home, 'bin', 'verification-resources');
  const taken = path.join(home, 'taken');
  fs.writeFileSync(taken, '');
  fs.unlinkSync(program);
  fs.writeFileSync(
    program,
    `#!/usr/bin/env python3
import pathlib, runpy, sys, time
program = ${JSON.stringify(installed.program)}
sys.path.insert(0, ${JSON.stringify(installed.runtime)})
from shell.lib.verification_resources import policy, pressure
taken, measure = pathlib.Path(${JSON.stringify(taken)}), pressure.Wait.run
def wait(self, check, *rest):
    while taken.exists():
        check()
        time.sleep(0.05)
    return measure(self, check, *rest)
pressure.Wait.run = wait
if taken.exists():
    policy.SEAT_WAIT['limit_ms'] = 300
sys.argv[0] = program
runpy.run_path(program, run_name='__main__')
`,
    { mode: 0o700 }
  );
  return () => fs.unlinkSync(taken);
}

/**
 * @param {string} directory
 * @returns {any[]}
 */
function exitRecords(directory) {
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.exit'))
    .map((name) =>
      JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
    );
}

/**
 * Match the original capture to its own exit, including a shared execution.
 *
 * @param {string} directory
 * @param {number} exit
 */
function checkEvidence(directory, exit) {
  for (const file of fs.readdirSync(directory)) {
    if (!file.endsWith('.exit')) {
      continue;
    }
    const record = JSON.parse(
      fs.readFileSync(path.join(directory, file), 'utf8')
    );
    if (record.exit === exit) {
      const capture = path.join(directory, file.replace(/\.exit$/, '.capture'));
      const sha256 = createHash('sha256')
        .update(fs.readFileSync(capture))
        .digest('hex');
      expect(record.hash).toBe(sha256);
      return { record, capture, sha256 };
    }
  }
  throw new Error('missing original exit ' + exit);
}

/**
 * Run Vitest with one seat. Only the launcher's 300s idle timer is shortened.
 *
 * @param {string} home
 * @param {string} repo
 * @param {string} source
 */
function progressSuite(home, repo, source) {
  const clock = path.join(home, 'clock.mjs');
  fs.writeFileSync(
    clock,
    'const original=globalThis.setTimeout;globalThis.setTimeout=(fn,ms,...args)=>original(fn,ms===300000?5000:ms,...args);'
  );
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    `#!/bin/sh\nexec "${process.execPath}" "${VITEST}" "$@"\n`
  );
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.writeFileSync(
    path.join(repo, 'vitest.config.mjs'),
    "export default { test: { name: 'fixture', globals: true, testTimeout: 30000 } };\n"
  );
  fs.writeFileSync(path.join(repo, 'a.test.js'), source);
  return {
    VITEST_MAX_WORKERS: '1',
    NODE_OPTIONS: '--import=' + pathToFileURL(clock).href
  };
}

test('keeps one long Vitest file running while it reports finished tests', async () => {
  const { home, repo, quick, check, host } = await isolated(
    'beads-ui',
    INSTALLED
  );
  const options = progressSuite(
    home,
    repo,
    `import { setTimeout as delay } from 'node:timers/promises';
     test('ready', () => {});
     for (let i = 0; i < 7; i++) {
       test('step ' + i, () => delay(900));
     }`
  );
  const request = quick(1);

  const exit = check(request, options);

  expect(exit).toBe(0);
  expect(await host.call('result', request)).toMatchObject({
    state: 'finished',
    granted: 1,
    exit: 0
  });
  expect(exitRecords(host.directory)[0]).not.toHaveProperty('stopped');
}, 30000);

const HANG = 'new Promise(() => {})';
test.each([
  {
    phase: 'loading',
    source: `await ${HANG};`,
    finished: 0,
    last: null
  },
  {
    phase: 'running a test',
    source: `test('fails', () => { throw new Error('failed'); });
             test.skip('skips', () => {});
             test('끝\\n' + '🌿'.repeat(10000), () => {});
             test('hangs', () => ${HANG});`,
    finished: 3,
    last: expect.stringMatching(/^끝 🌿+…$/u)
  }
])(
  'records the file and finished tests when Vitest stalls while $phase',
  async ({ source, finished, last }) => {
    const { home, repo, host, quick, check } = await isolated(
      'beads-ui',
      INSTALLED
    );
    const options = progressSuite(home, repo, source);
    const request = quick(1);

    const exit = check(request, options);

    expect(exit).toBe(124);
    expect(await host.call('result', request)).toMatchObject({
      state: 'finished',
      exit: 124,
      child_live: false
    });
    const { record, capture } = checkEvidence(host.directory, 124);
    expect(record.stopped).toEqual({
      limit_seconds: 300,
      granted: 1,
      unfinished: [{ file: 'a.test.js', project: 'fixture', finished, last }]
    });
    const lines = fs
      .readFileSync(capture, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('verification: stopped'));
    const name = record.stopped.unfinished[0].last;
    expect(lines).toEqual([
      `verification: stopped after 300s without a finished test (1 worker): [fixture] a.test.js (${finished} finished${name ? ', last: ' + name : ''})`
    ]);
  },
  30000
);

test.each([
  ['passes', false, 0, 3],
  ['still fails', true, 1, 4]
])(
  'judges a real Vitest suite that %s after each failed file ran alone',
  async (_, broken, exit, runs) => {
    const { home, repo, host, quick, check } = await isolated(
      'beads-ui',
      INSTALLED
    );
    fs.writeFileSync(
      path.join(home, 'bin', 'vitest'),
      `#!/bin/sh\necho run >> "$HOME/runs"\nexec "${process.execPath}" "${VITEST}" "$@"\n`
    );
    // Vitest leaves its cache below an existing dependency directory.
    fs.mkdirSync(path.join(repo, 'node_modules'));
    fs.writeFileSync(
      path.join(repo, 'vitest.config.mjs'),
      "const alone = process.argv.some((arg) => arg.endsWith('.test.js'));\n" +
        "export default { test: { globals: true, env: { ALONE: alone ? 'yes' : 'no' } } };\n"
    );
    const assertion = "test('runs', () => expect(process.env.ALONE).toBe(";
    fs.writeFileSync(
      path.join(repo, 'a.test.js'),
      "test('runs', () => expect(1).toBe(1));\n"
    );
    for (const name of ['b.test.js', 'c.test.js']) {
      fs.writeFileSync(path.join(repo, name), assertion + "'yes'));\n");
    }
    if (broken) {
      fs.writeFileSync(
        path.join(repo, 'd.test.js'),
        "test('runs', () => expect(1).toBe(2));\n"
      );
    }
    const request = quick(1);
    const failure = {
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      files: [
        {
          file: 'd.test.js',
          error: expect.stringContaining('expected 1 to be 2')
        }
      ]
    };

    const result = check(request, { VITEST_MAX_WORKERS: '1' });

    expect(result).toBe(exit);
    expect(runCount(home)).toBe(runs);
    expect(await host.call('result', request)).toMatchObject({
      state: 'finished',
      attempts: 1,
      exit
    });
    expect(exitRecords(host.directory)).toEqual([
      expect.objectContaining({
        exit,
        rerun: {
          version: 1,
          failed: broken ? ['d.test.js'] : [],
          baseline: [],
          warnings: expect.arrayContaining([
            'warnings: 2 (retried=2 baseline=0 advisory=0)'
          ]),
          retried: ['b.test.js', 'c.test.js'],
          final: broken,
          ...(broken ? { run_failures: { full: failure, alone: failure } } : {})
        }
      })
    ]);
  },
  40000
);

test('keeps the full run failure when an isolated file stops reacting', async () => {
  const { home, repo, host, quick, check } = await isolated(
    'beads-ui',
    INSTALLED
  );
  planVitest(home, repo, [
    { exit: 1, states: { 'a.test.js': 'passed', 'b.test.js': 'failed' } },
    { run: "process.on('SIGTERM',()=>{});setTimeout(()=>{},15000)" }
  ]);
  const clock = path.join(home, 'clock.mjs');
  fs.writeFileSync(
    clock,
    'const original=globalThis.setTimeout;globalThis.setTimeout=(fn,ms,...args)=>original(fn,ms===300000?500:ms,...args);'
  );
  const request = quick(1);

  const result = check(request, {
    NODE_OPTIONS: '--import=' + pathToFileURL(clock).href
  });

  expect(result).toBe(1);
  expect(runCount(home)).toBe(2);
  expect(exitRecords(host.directory)[0].rerun).toMatchObject({ final: false });
  expect(await host.call('result', request)).toMatchObject({
    exit: 1,
    attempts: 1,
    child_live: false
  });
}, 25000);

/**
 * Break only the installed runner's journal connection while a marker file
 * exists. Its real recovery then ends the check and returns the attempt.
 *
 * @param {string} home
 */
function interruptJournal(home) {
  const installed = verifiedProvider([INSTALLED]);
  const program = path.join(home, 'bin', 'verification-resources');
  fs.unlinkSync(program);
  fs.writeFileSync(
    program,
    `#!/usr/bin/env python3
import os, pathlib, runpy, sqlite3, sys
program = ${JSON.stringify(installed.program)}
if sys.argv[1] != 'run':
    os.execv(program, [program, *sys.argv[1:]])
sys.path.insert(0, ${JSON.stringify(installed.runtime)})
from shell.lib.verification_resources import queue
queue.UNSEEN_SECONDS = 1
broken, connect = pathlib.Path.home() / 'broken', sqlite3.connect
def interrupted(*args, **options):
    if broken.exists():
        raise sqlite3.OperationalError('database is locked')
    return connect(*args, **options)
sqlite3.connect = interrupted
sys.argv[0] = program
runpy.run_path(program, run_name='__main__')
`,
    { mode: 0o700 }
  );
}

const INTERRUPTED =
  "fs.writeFileSync(HOME+'/broken','');process.on('SIGTERM',()=>{fs.unlinkSync(HOME+'/broken');process.exit(0)});setTimeout(()=>{},15000)";

test.each(['independent', 'automatic'])(
  'runs an %s check again after the runner lost it without touching the first capture',
  async (obligation) => {
    const { home, repo, host, quick, check } = await isolated(
      'beads-ui',
      INSTALLED
    );
    interruptJournal(home);
    planVitest(home, repo, [{ run: INTERRUPTED }, { exit: 0 }]);
    const request = { ...quick(1), obligation };
    expect(check(request)).toBe(125);
    const captures = fs
      .readdirSync(host.directory)
      .filter((name) => name.endsWith('.capture'));
    fs.appendFileSync(path.join(host.directory, captures[0]), 'lost run\n');

    const again = check(request);

    expect(again).toBe(0);
    expect(check(request)).toBe(0);
    expect(runCount(home)).toBe(2);
    expect(captures).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(host.directory, captures[0]), 'utf8')
    ).toBe('lost run\n');
  },
  40000
);

test('keeps a finished result closed to a second run of the same request', async () => {
  const { home, repo, host, quick, check } = await isolated(
    'beads-ui',
    INSTALLED
  );
  planVitest(home, repo, [{ exit: 3 }, { exit: 0 }]);
  const request = quick(1);
  expect(check(request)).toBe(3);
  const [record] = exitRecords(host.directory);

  const again = check(request);

  expect(again).toBe(3);
  expect(runCount(home)).toBe(1);
  expect(exitRecords(host.directory)).toEqual([record]);
}, 25000);

test('settles a result recorded after its runner died', async () => {
  const { home, host, quick, check } = await isolated('beads-ui', INSTALLED);
  fs.writeFileSync(
    path.join(home, 'bin', 'vitest'),
    '#!/bin/sh\necho run >> "$HOME/runs"\nkill -9 "$(ps -o ppid= -p "$PPID" | tr -d " ")"\nsleep 1\n'
  );
  const request = quick(1);
  check(request);

  const result = check(request);

  expect(result).toBe(0);
  expect(runCount(home)).toBe(1);
  expect(await host.call('result', request)).toMatchObject({
    state: 'finished',
    attempts: 1,
    exit: 0
  });
}, 25000);

/**
 * Prepare one approved check through the workflow helper. It belongs to a
 * direct session unless the caller names the Worker attempt that owns it.
 *
 * @param {string} [attempt_id]
 * @param {boolean} [shared] - Approve the command as a shared execution runs it
 * @param {Record<string,unknown>} [overrides]
 * @param {Awaited<ReturnType<typeof isolated>>} [fixture]
 */
async function approvedCheck(
  attempt_id,
  shared = false,
  overrides = {},
  fixture
) {
  const { home, repo, env, git, host, quick } =
    fixture ?? (await isolated('beads-ui', INSTALLED));
  git('commit', '--allow-empty', '-m', 'session change');
  const command = ['vitest', 'run'];
  const request = {
    ...quick(1),
    route: 'check',
    stage: 'pre-handoff',
    bead_id: 'UI-1',
    obligation: 'automatic',
    ...(attempt_id ? { attempt_id } : {}),
    ...overrides
  };
  // Some runners do not carry a session approval over to a shared execution,
  // so this check starts directly unless the caller asks for the shared form.
  const approved = shared
    ? command
    : [process.execPath, RUNNER, 'managed-child', ...command];
  const owner_env = {
    ...env,
    ...(attempt_id
      ? {
          BDUI_ATTEMPT_ID: attempt_id,
          WORKFLOW_BEAD_ID: request.bead_id,
          BDUI_WORKER_DECISION: '1'
        }
      : { CLAUDE_CODE_SESSION_ID: request.owner })
  };
  const session = {
    runtime: 'claude',
    session_id: request.owner,
    authority: 'impl_entry',
    session_ref: 'claude:' + request.owner + '@fixture'
  };
  const approval = path.join(home, 'approval.json');
  fs.writeFileSync(
    approval,
    JSON.stringify({
      approval_id: 'private',
      approved: true,
      paths: ['checks/'],
      progress_version: 1,
      ...(attempt_id ? {} : { session }),
      request,
      command: approved
    }),
    { mode: 0o600 }
  );
  /** @param {string[]} [options] */
  function helper(options = []) {
    const result = spawnSync(
      'python3',
      [REPAIR, '--approval', approval, ...options],
      { cwd: repo, env: owner_env, encoding: 'utf8', timeout: 15000 }
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }
  const receipt = helper();
  if (!fixture) {
    planVitest(home, repo, [{ exit: 0 }, { exit: 0 }]);
  }
  /**
   * @param {NodeJS.ProcessEnv} [extra]
   * @param {string} [file]
   */
  function launch(extra = {}, file = receipt.file) {
    return spawnSync(process.execPath, [RUNNER, 'test', ...command], {
      cwd: repo,
      env: { ...owner_env, ...extra, VERIFICATION_QUEUE_FILE: file },
      encoding: 'utf8',
      timeout: 20000
    });
  }
  const descriptor = JSON.parse(fs.readFileSync(receipt.file, 'utf8'));
  return {
    home,
    repo,
    host,
    approved,
    launch,
    descriptor,
    helper,
    receipt,
    env: owner_env
  };
}

test.skipIf(!stopped_supported).each(['headless', 'session'])(
  'resumes a stopped %s check from its unfinished file after merging only the base',
  async (lane) => {
    const fixture = await isolated('beads-ui', INSTALLED);
    const { home, repo, git, tip, host } = fixture;
    const options = progressSuite(home, repo, `test('waits', () => ${HANG});`);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    git('add', '.gitignore', 'vitest.config.mjs', 'a.test.js');
    git('commit', '-m', 'base with a stalled test');
    git('push', 'origin', 'HEAD:main');
    git('checkout', '-b', 'worker');
    const shared = lane === 'headless';
    const { receipt, approved, helper, launch, env, descriptor } =
      await approvedCheck(
        shared ? 'attempt-round' : undefined,
        shared,
        {},
        fixture
      );
    const { ticket, generation } = receipt;
    /**
     * @param {string} option
     * @param {Record<string,unknown>} evidence
     */
    function submit(option, evidence) {
      const file = path.join(home, option + '.json');
      fs.writeFileSync(file, JSON.stringify(evidence), { mode: 0o600 });
      return helper([option, file]);
    }

    const first = launch(options);
    expect(first.status, first.stderr).toBe(124);
    const { record, capture, sha256 } = checkEvidence(host.directory, 124);
    expect(record.stopped?.unfinished).toHaveLength(1);
    const failed_items = record.stopped.unfinished.map(
      (/** @type {{file:string}} */ item) => item.file
    );
    const causes = { [failed_items[0]]: 'unresolved-promise' };
    expect(
      submit('--result', {
        ticket,
        generation,
        command: approved,
        candidate: descriptor.candidate,
        exit: first.status,
        capture,
        sha256,
        failed_items,
        causes
      })
    ).toMatchObject({ action: 'failed' });
    git('checkout', 'main');
    fs.writeFileSync(
      path.join(repo, 'a.test.js'),
      "test('returns', () => {});\n"
    );
    git('add', 'a.test.js');
    git('commit', '-m', 'resolve the stalled test on main');
    git('push', 'origin', 'HEAD:main');
    git('checkout', 'worker');
    git('merge', '--no-edit', 'main');
    const candidate = git('rev-parse', 'HEAD');
    const command = [
      process.execPath,
      RUNNER,
      'test',
      'vitest',
      'run',
      ...failed_items
    ];
    const alone = spawnSync(command[0], command.slice(1), {
      cwd: repo,
      env: { ...env, ...options },
      encoding: 'utf8',
      timeout: 20000
    });
    expect(alone.status, alone.stdout + alone.stderr).toBe(0);
    const related = path.join(home, 'related');
    fs.writeFileSync(related, alone.stdout, { mode: 0o600 });
    const next = submit('--repair', {
      ticket,
      generation,
      failure_sha256: sha256,
      cause: causes,
      fix: 'merge-base',
      candidate,
      base_sha: tip(),
      changed_paths: [],
      affected_items: failed_items,
      related: [
        {
          candidate,
          command,
          items: failed_items,
          exit: alone.status,
          capture: related,
          sha256: createHash('sha256').update(alone.stdout).digest('hex')
        }
      ]
    });
    expect(next).toMatchObject({ action: 'run', ticket, generation: 2 });
    const second = launch(options, next.file);

    expect(second.status, second.stderr).toBe(0);
    const passed = checkEvidence(host.directory, 0);
    expect(
      submit('--result', {
        ticket,
        generation: next.generation,
        candidate,
        command: approved,
        exit: second.status,
        capture: passed.capture,
        sha256: passed.sha256
      })
    ).toMatchObject({ action: 'passed', ticket, generation: 2 });
    expect(
      await host.call('result', {
        ...JSON.parse(fs.readFileSync(next.file, 'utf8')),
        include_shared: shared
      })
    ).toMatchObject({ attempts: shared ? 0 : 2, used_attempts: 2 });
  },
  90000
);

test('runs the approved check of a direct session that names no Worker attempt', async () => {
  const { home, host, launch, descriptor } = await approvedCheck();
  expect(descriptor.attempt_id).toBeUndefined();

  const first = launch();
  const duplicate = launch();

  expect([first.status, duplicate.status], first.stderr).toEqual([0, 0]);
  expect(runCount(home)).toBe(1);
  expect(await host.call('result', descriptor)).toMatchObject({
    state: 'finished',
    worker_round: 1,
    used_attempts: 1
  });
}, 40000);

test('resumes a shared check stopped before its start on the same ticket', async () => {
  const { home, repo, host, launch, descriptor, receipt } = await approvedCheck(
    'attempt-round',
    true
  );
  planVitest(home, repo, [{ exit: 0, run: "console.log('passed')" }]);
  // Block access to the fixture's file remote only after admission.
  const stopped = launch({ GIT_ALLOW_PROTOCOL: '' });
  expect(stopped.status, stopped.stderr).toBe(125);
  const paused = await executed(host);
  expect(paused).toMatchObject({
    state: 'paused',
    reason: 'candidate_unconfirmed',
    attempts: 0
  });
  expect(runCount(home)).toBe(0);

  const resumed = launch();
  const duplicate = launch();

  expect(resumed.status, resumed.stderr).toBe(0);
  expect(duplicate.status, duplicate.stderr).toBe(0);
  expect(runCount(home)).toBe(1);
  expect(await executed(host)).toMatchObject({
    ticket: paused.ticket,
    state: 'finished',
    attempts: 1
  });
  expect(await host.call('status', descriptor)).toMatchObject({
    ticket: receipt.ticket,
    used_attempts: 1
  });
}, 40000);

test('reads the passed shared round of a Worker attempt again without its tool or a readable common runner', async () => {
  const { home, repo, host, env, launch, descriptor } = await approvedCheck(
    'attempt-round',
    true
  );
  // The host confirms a shared round only from an output that is not empty.
  planVitest(home, repo, [
    { exit: 0, run: "process.stdout.write('passed\\n')" },
    { exit: 0 }
  ]);
  const bin = path.join(home, 'bin');
  const PATH = env.PATH.split(path.delimiter)
    .filter((dir) => dir === bin || !fs.existsSync(path.join(dir, 'vitest')))
    .join(path.delimiter);
  const hook = path.join(home, 'unreadable.mjs');
  fs.writeFileSync(
    hook,
    `import fs from 'node:fs';
const read = fs.readFileSync;
fs.readFileSync = (file, ...options) => {
  if (String(file).endsWith('/bin/verification-resources')) {
    throw new Error('unreadable');
  }
  return read(file, ...options);
};
`
  );
  const first = launch({ PATH });
  fs.unlinkSync(path.join(bin, 'vitest'));

  const again = launch({
    PATH,
    NODE_OPTIONS: '--import=' + pathToFileURL(hook).href
  });

  expect([first.status, again.status], again.stderr).toEqual([0, 0]);
  expect(runCount(home)).toBe(1);
  expect(await host.call('status', descriptor)).toMatchObject({
    state: 'paused',
    reason: 'yielded',
    used_attempts: 1
  });
}, 40000);

test('names the direct command when the host refuses a session approval of the shared one', async () => {
  const { home, launch } = await approvedCheck(undefined, true);
  frontHost(
    home,
    `if sys.argv[1:3] == ['queue', 'submit']:
    data = sys.stdin.buffer.read()
    if json.loads(data)['obligation'] == 'shared-execution':
        with open(home / 'refused', 'a') as log:
            log.write('refused\\n')
        print('session approval missing', file=sys.stderr)
        sys.exit(125)
    sys.exit(subprocess.run([program, *sys.argv[1:]], input=data).returncode)`
  );

  const result = launch();

  expect(result.status).toBe(125);
  expect(fs.readFileSync(path.join(home, 'refused'), 'utf8')).toBe('refused\n');
  expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
  expect(result.stderr).toContain(
    JSON.stringify([process.execPath, RUNNER, 'managed-child', 'vitest', 'run'])
  );
}, 30000);

test('rejects a session approval presented from a Worker', async () => {
  const { home, launch } = await approvedCheck();

  const result = launch({ BDUI_ATTEMPT_ID: 'worker-1' });

  expect(result.status).toBe(125);
  expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
}, 30000);

test('hands the final failure of a PR check to its operation', async () => {
  const { createLandingTurns, operationTurn, operationContext } =
    await import('./verification-turns.js');
  const { privateRecord } = await import('./verification-queue.js');
  const { home, env, git, host, repo, candidate, tip } = await isolated(
    'beads-ui',
    INSTALLED
  );
  const checkout = path.join(home, 'verification');
  const target = candidate(1);
  git('worktree', 'add', '--detach', checkout, target.base_sha);
  const tree = git('write-tree');
  const turn = await createLandingTurns(repo, host).acquire({
    ...target,
    authority_key: 'approval',
    refresh: async () => tip(),
    approved_head_sha: target.head_sha
  });
  operationTurn(
    'verification',
    { token: turn.token, checkout, tree, priority_required: true },
    host
  );
  const file = await operationContext(
    'verification',
    {
      repo_id: repo,
      deploy_worktree: checkout,
      attempt_id: 'attempt',
      target_sha: target.head_sha,
      target_base: target.branch,
      effective_base_sha: target.base_sha,
      target_tree: tree,
      subjects: [{ bead_id: target.bead_id, merged_sha: target.head_sha }]
    },
    host
  );
  const reference = privateRecord(String(file)).reference;
  planVitest(home, checkout, [
    { exit: 1, states: { 'a.test.js': 'passed', 'b.test.js': 'failed' } },
    { exit: 1, states: { 'b.test.js': 'failed' } }
  ]);
  const verdict = path.join(home, 'verdict', 'final.json');
  const start = () =>
    spawnSync(
      process.execPath,
      [RUNNER, 'test', 'vitest', 'run', '--reporter=/fixture/progress.mjs'],
      {
        cwd: checkout,
        env: {
          ...env,
          VERIFICATION_REQUEST_ID: reference.request_id,
          VERIFICATION_RUN_ID: 'verification',
          VERIFICATION_PR_CONTEXT: file,
          VERIFICATION_ATTEMPT_ID: reference.attempt_id,
          VERIFICATION_BEAD_ID: target.bead_id,
          VERIFICATION_VERDICT_FILE: verdict,
          REPO_OPS_TARGET_SHA: target.head_sha,
          REPO_OPS_TARGET_BASE: target.branch
        },
        encoding: 'utf8',
        timeout: 15000
      }
    );
  expect(start().status).toBe(1);
  fs.unlinkSync(verdict);

  const replay = start();

  expect(replay.status, replay.stderr).toBe(1);
  expect(runCount(home)).toBe(2);
  expect(privateRecord(verdict)).toEqual({
    version: 1,
    target_sha: target.head_sha,
    failed: ['b.test.js']
  });
  await turn.release();
}, 40000);

const TOOL_CHANGED = "fs.appendFileSync(HOME+'/bin/vitest','// changed\\n')";

/**
 * Keep the planned tool to put back after a run changed it.
 *
 * @param {string} home
 */
function savedTool(home) {
  const file = path.join(home, 'bin', 'vitest');
  const bytes = fs.readFileSync(file);
  return () => fs.writeFileSync(file, bytes);
}

/**
 * Read the one request that the host really executed. A shared check has its
 * own, separate from the consumer that asked for it.
 *
 * @param {import('./verification-queue.js').VerificationQueue} host
 */
async function executed(host) {
  const files = fs
    .readdirSync(host.directory)
    .filter((name) => name.endsWith('.request'));
  expect(files).toHaveLength(1);
  return host.call(
    'status',
    JSON.parse(fs.readFileSync(path.join(host.directory, files[0]), 'utf8'))
  );
}

/**
 * Run a snippet before the installed host sees a command.
 *
 * @param {string} home
 * @param {string} snippet
 */
function frontHost(home, snippet) {
  const { program } = verifiedProvider([INSTALLED]);
  const file = path.join(home, 'bin', 'verification-resources');
  fs.unlinkSync(file);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
program, home = ${JSON.stringify(program)}, pathlib.Path.home()
${snippet}
os.execv(program, [program, *sys.argv[1:]])
`,
    { mode: 0o700 }
  );
}

/**
 * Plan starts that end without a result because the tool changed under each
 * run. Only an automatic check runs a second time inside one start.
 *
 * @param {string} obligation
 * @param {number} [starts]
 */
function voidStarts(obligation, starts = 1) {
  const runs = starts * (obligation === 'automatic' ? 2 : 1);
  return Array.from({ length: runs }, () => ({ exit: 0, run: TOOL_CHANGED }));
}

test.each(['independent', 'automatic'])(
  'returns the attempt of an %s check whose tool kept changing and starts it once more',
  async (obligation) => {
    const { home, repo, host, quick, check } = await isolated(
      'beads-ui',
      INSTALLED
    );
    const lost = voidStarts(obligation);
    planVitest(home, repo, [...lost, { exit: 0 }]);
    const restore = savedTool(home);
    const request = { ...quick(1), obligation };
    const invalid = check(request);
    const returned = await executed(host);
    restore();

    const again = check(request);

    expect([invalid, again]).toEqual([125, 0]);
    expect(returned).toMatchObject({
      state: 'paused',
      attempts: 0,
      voided: [{ cause: 'tool_version', exit: 0 }]
    });
    expect(await executed(host)).toMatchObject({
      state: 'finished',
      attempts: 1,
      exit: 0
    });
    expect(runCount(home)).toBe(lost.length + 1);
  },
  40000
);

test.each(['independent', 'automatic'])(
  'stops an %s check without another run after two starts in a row lost their tool',
  async (obligation) => {
    const { home, repo, host, quick, check } = await isolated(
      'beads-ui',
      INSTALLED
    );
    const lost = voidStarts(obligation, 2);
    planVitest(home, repo, [...lost, { exit: 0 }]);
    const restore = savedTool(home);
    const request = { ...quick(1), obligation };
    check(request);
    restore();
    check(request);
    restore();

    const third = check(request);

    expect(third).toBe(125);
    expect(runCount(home)).toBe(lost.length);
    expect(await executed(host)).toMatchObject({
      state: 'paused',
      reason: 'void_repeated',
      attempts: 0,
      void_hold: { cause: 'tool_version', count: 2 }
    });
  },
  40000
);

test.each(['independent', 'automatic'])(
  'keeps the spent attempt of a failed %s check whose tool changed',
  async (obligation) => {
    const { home, repo, host, quick, check } = await isolated(
      'beads-ui',
      INSTALLED
    );
    planVitest(home, repo, [{ exit: 3, run: TOOL_CHANGED }, { exit: 0 }]);
    const restore = savedTool(home);
    const request = { ...quick(1), obligation };
    check(request);
    restore();

    const again = check(request);

    expect(again).toBe(3);
    expect(runCount(home)).toBe(1);
    const row = await executed(host);
    expect(row).toMatchObject({ state: 'finished', attempts: 1, exit: 3 });
    expect(row.voided ?? []).toEqual([]);
  },
  40000
);

/**
 * Change the tool once, after the host accepted the next check and before that
 * check starts.
 *
 * @param {string} home
 */
function changeToolBeforeStart(home) {
  frontHost(
    home,
    `if sys.argv[1] == 'run' and (home / 'drift').exists():
    (home / 'drift').unlink()
    with open(home / 'bin' / 'vitest', 'a') as tool:
        tool.write('// changed\\n')`
  );
  fs.writeFileSync(path.join(home, 'drift'), '');
}

test('spends one attempt on a check whose tool changed before it started', async () => {
  const { home, repo, host, quick, check } = await isolated(
    'beads-ui',
    INSTALLED
  );
  changeToolBeforeStart(home);
  planVitest(home, repo, [{ exit: 0 }]);

  const result = check(quick(1));

  expect(result).toBe(0);
  expect(runCount(home)).toBe(1);
  const row = await executed(host);
  expect(row).toMatchObject({ state: 'finished', attempts: 1, exit: 0 });
  expect(row.voided ?? []).toEqual([]);
}, 40000);

test('starts a returned check again while its tool stays changed', async () => {
  const { home, repo, host, quick, check } = await isolated(
    'beads-ui',
    INSTALLED
  );
  planVitest(home, repo, [{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }]);
  const request = quick(1);
  check(request);

  const again = check(request);

  expect(again).toBe(0);
  expect(runCount(home)).toBe(2);
  expect(await executed(host)).toMatchObject({
    state: 'finished',
    attempts: 1,
    exit: 0
  });
}, 40000);

test('checks the next candidate with the returned attempt under the changed tool', async () => {
  const { home, repo, git, quick, check } = await isolated(
    'beads-ui',
    INSTALLED
  );
  planVitest(home, repo, [{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }]);
  const request = quick(1);
  check(request);
  git('commit', '--allow-empty', '-m', 'next candidate');

  const next = check({
    ...quick(1),
    previous_candidate: request.candidate
  });

  expect(next).toBe(0);
  expect(runCount(home)).toBe(2);
}, 40000);

test.each([
  [
    'does not offer it',
    `if sys.argv[1] == 'capabilities':
    reply = json.loads(subprocess.run([program, *sys.argv[1:]], capture_output=True, check=True).stdout)
    reply['features'] = [name for name in reply['features'] if name != 'void']
    print(json.dumps(reply))
    sys.exit()`
  ],
  [
    'rejects it',
    `if sys.argv[1:3] == ['queue', 'void']:
    sys.exit(2)`
  ]
])(
  'keeps the spent attempt of an invalid result when the host %s',
  async (_, snippet) => {
    const { home, repo, host, quick, check } = await isolated(
      'beads-ui',
      INSTALLED
    );
    frontHost(home, snippet);
    planVitest(home, repo, [{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }]);
    const request = quick(1);

    const results = [check(request), check(request)];

    expect(results).toEqual([125, 125]);
    expect(runCount(home)).toBe(1);
    expect(await executed(host)).toMatchObject({
      state: 'finished',
      attempts: 1,
      exit: 0
    });
  },
  40000
);

test.each([
  ['direct session', undefined],
  ['Worker attempt', 'attempt-round']
])(
  'returns the attempt of a %s check whose tool kept changing',
  async (_, attempt_id) => {
    const { home, host, launch } = await approvedCheck(attempt_id);
    const lost = voidStarts('automatic');
    planVitest(home, home, [...lost, { exit: 0 }]);
    const restore = savedTool(home);
    const invalid = launch();
    const returned = await executed(host);
    restore();

    const again = launch();

    expect([invalid.status, again.status], again.stderr).toEqual([125, 0]);
    expect(returned).toMatchObject({
      state: 'paused',
      used_attempts: 0,
      voided: [{ cause: 'tool_version', exit: 0 }]
    });
    expect(await executed(host)).toMatchObject({ used_attempts: 1, exit: 0 });
    expect(runCount(home)).toBe(lost.length + 1);
  },
  40000
);

/**
 * Start one Worker command that hands its foreground check over, and asks for
 * the same check once more after putting the planned tool back.
 *
 * @param {string} obligation
 */
async function handedOffTwice(obligation) {
  const { env, home, repo, host, quick } = await isolated(
    'beads-ui',
    INSTALLED
  );
  const { inspectProcess } = await import('./process-controller.js');
  const request = {
    ...quick(1),
    route: 'check',
    stage: 'pre-handoff',
    owner: 'worker',
    attempt_id: 'worker',
    bead_id: 'UI-1',
    handoff: true,
    obligation
  };
  /** @param {Array<Parameters<typeof planVitest>[2][number]>} plan */
  function start(plan) {
    planVitest(home, repo, plan);
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
    const fs=require('fs'),{HOME,VERIFICATION_QUEUE_FILE:file}=process.env;
    const request={...JSON.parse(process.argv[1]),owner_pid:process.pid};
    fs.writeFileSync(file,JSON.stringify(request),{mode:0o600});
    const tool=HOME+'/bin/vitest',bytes=fs.readFileSync(tool);
    const exits=[0,1].map(()=>{
      fs.writeFileSync(tool,bytes);
      return require('child_process').spawnSync(process.execPath,[process.argv[2],'test','vitest','run'],{stdio:'inherit'}).status;
    });
    fs.writeFileSync(HOME+'/exits',JSON.stringify(exits));
  `,
        JSON.stringify(request),
        RUNNER
      ],
      {
        cwd: repo,
        detached: true,
        stdio: 'ignore',
        env: {
          ...env,
          VERIFICATION_QUEUE_FILE: path.join(home, 'request'),
          BDUI_ATTEMPT_ID: 'worker',
          WORKFLOW_REPO_ROOT: repo,
          WORKFLOW_BEAD_ID: 'UI-1'
        }
      }
    );
    onTestFinished(() => {
      if (child.exitCode === null) {
        process.kill(-Number(child.pid), 'SIGKILL');
      }
    });
    const identity = inspectProcess(Number(child.pid));
    const attempt = {
      repo,
      status: 'running',
      attempt_id: 'worker',
      bead_id: 'UI-1',
      process_identity: {
        pid: child.pid,
        pgid: identity.pgid,
        started_at: identity.started_at
      }
    };
    return { child, attempt };
  }
  const exits = () =>
    JSON.parse(fs.readFileSync(path.join(home, 'exits'), 'utf8'));
  return { home, repo, host, request, start, exits };
}

test('resumes the Worker through a new handoff after its returned check succeeds', async () => {
  const { home, repo, host, request, start, exits } =
    await handedOffTwice('independent');
  const { inspectHandoffs, resumeVerification } =
    await import('./verification-handoff.js');
  vi.stubEnv('HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  /** @param {number} run */
  const held = (run) =>
    `while(!fs.existsSync(HOME+'/accepted-${run}'))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);`;
  const { child, attempt } = start([
    { exit: 0, run: held(0) + TOOL_CHANGED },
    { exit: 0, run: held(1) }
  ]);
  /** @type {string[]} */
  const phases = [];
  const returns = () => phases.filter((phase) => phase === 'return').length;

  await vi.waitFor(
    async () => {
      for (const row of await inspectHandoffs(
        repo,
        { worker: attempt },
        async () => ({ ok: true, path: repo }),
        () => true,
        () => {}
      )) {
        if (row.phase !== phases.at(-1)) {
          phases.push(row.phase);
        }
        if (row.phase === 'running') {
          fs.writeFileSync(path.join(home, 'accepted-' + returns()), '');
        } else if (row.phase === 'return') {
          resumeVerification(row.file, row.journal);
        }
      }
      expect(child.exitCode).not.toBeNull();
    },
    { timeout: 25000, interval: 200 }
  );

  expect(exits()).toEqual([125, 0]);
  expect(returns()).toBe(2);
  expect(await host.call('result', request)).toMatchObject({
    state: 'finished',
    attempts: 1,
    exit: 0
  });
}, 40000);

test.each(['independent', 'automatic'])(
  'finishes a returned %s check that no scheduler took over',
  async (obligation) => {
    const { home, start, exits } = await handedOffTwice(obligation);
    const lost = voidStarts(obligation);

    const { child } = start([...lost, { exit: 0 }]);
    await vi.waitFor(() => expect(child.exitCode).not.toBeNull(), {
      timeout: 25000,
      interval: 200
    });

    expect(exits()).toEqual([125, 0]);
    expect(runCount(home)).toBe(lost.length + 1);
  },
  40000
);

test('starts the returned check of a Worker attempt again while its tool stays changed', async () => {
  const { home, host, launch } = await approvedCheck('attempt-round');
  const lost = voidStarts('automatic');
  planVitest(home, home, [...lost, { exit: 0 }]);
  launch();

  const again = launch();

  expect(again.status, again.stderr).toBe(0);
  expect(runCount(home)).toBe(lost.length + 1);
  expect(await executed(host)).toMatchObject({
    state: 'finished',
    used_attempts: 1,
    exit: 0
  });
}, 40000);

// Hold a planned run until the test lets it end.
const HELD =
  "while(!fs.existsSync(HOME+'/go'))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);";

/**
 * Attach two automatic checks to one shared execution while its first planned
 * run is held. Each keeps the attempt limit its owner wrote, if any.
 *
 * @param {Parameters<typeof planVitest>[2]} plan
 * @param {Array<number|undefined>} [limits]
 */
async function attachedConsumers(plan, limits = []) {
  const { digest } = await import('./verification-queue.js');
  const { env, home, repo, host, quick } = await isolated(
    'beads-ui',
    INSTALLED
  );
  const go = () => fs.writeFileSync(path.join(home, 'go'), '');
  onTestFinished(go);
  planVitest(home, repo, plan);
  /** @param {number} n */
  async function attach(n) {
    const attempt_limit = limits[n - 1];
    const request = {
      ...quick(n),
      route: 'check',
      stage: 'pre-handoff',
      obligation: 'automatic',
      ...(attempt_limit ? { attempt_limit } : {})
    };
    const file = path.join(home, 'request-' + n);
    fs.writeFileSync(file, JSON.stringify(request), { mode: 0o600 });
    const child = spawn(process.execPath, [RUNNER, 'test', 'vitest', 'run'], {
      cwd: repo,
      env: { ...env, VERIFICATION_QUEUE_FILE: file },
      stdio: 'ignore'
    });
    const link = path.join(host.directory, digest(request.request_id));
    await vi.waitFor(() => expect(fs.existsSync(link + '.link')).toBe(true), {
      timeout: 10000
    });
    return { request, child };
  }
  const consumers = [await attach(1), await attach(2)];
  async function finish() {
    go();
    await vi.waitFor(
      () => {
        for (const { child } of consumers) {
          expect(child.exitCode).not.toBeNull();
        }
      },
      { timeout: 20000 }
    );
    return consumers.map(({ child }) => child.exitCode);
  }
  return { home, host, consumers, finish };
}

test.each([
  [
    'the result of its second run',
    [{ exit: 0, run: HELD + TOOL_CHANGED }, { exit: 0 }],
    0
  ],
  ['the failure of the run itself', [{ exit: 3, run: HELD + TOOL_CHANGED }], 3]
])(
  'gives both consumers of a shared check whose tool changed %s from one start',
  async (_, plan, exit) => {
    const { home, host, consumers, finish } = await attachedConsumers(plan);

    const exits = await finish();

    expect(exits).toEqual([exit, exit]);
    expect(runCount(home)).toBe(plan.length);
    expect(await executed(host)).toMatchObject({
      state: 'finished',
      attempts: 1,
      exit
    });
    for (const { request } of consumers) {
      expect(await host.call('status', request)).toMatchObject({
        state: 'paused',
        reason: 'yielded',
        attempts: 0
      });
    }
  },
  40000
);

test.each([
  ['stops after one run', 'with', [undefined, 1], [125, 125], 1],
  ['runs once more', 'without', [1, undefined], [125, 0], 2]
])(
  '%s when only a consumer %s an attempt limit is left on a shared check whose tool changed',
  async (_, __, limits, exits, runs) => {
    const { home, host, consumers, finish } = await attachedConsumers(
      [{ exit: 0, run: HELD + TOOL_CHANGED }, { exit: 0 }],
      limits
    );
    await host.call('cancel', consumers[0].request);

    const ended = await finish();

    expect(ended).toEqual(exits);
    expect(runCount(home)).toBe(runs);
  },
  40000
);

test.each([
  ['during its run', false],
  ['before its start', true]
])(
  'checks a new request itself after the tool of a shared success changed %s and came back',
  async (_, before_its_start) => {
    const { home, repo, quick, check } = await isolated('beads-ui', INSTALLED);
    const shared = before_its_start
      ? [{ exit: 0 }]
      : [{ exit: 0, run: TOOL_CHANGED }, { exit: 0 }];
    planVitest(home, repo, [...shared, { exit: 0 }]);
    if (before_its_start) {
      changeToolBeforeStart(home);
    }
    const restore = savedTool(home);
    const passed = check({ ...quick(1), obligation: 'automatic' });
    restore();

    const next = check({ ...quick(2), obligation: 'automatic' });

    expect([passed, next]).toEqual([0, 0]);
    expect(runCount(home)).toBe(shared.length + 1);
  },
  40000
);

test('checks a new request itself after a shared check was started again in another environment', async () => {
  const { home, repo, quick, check } = await isolated('beads-ui', INSTALLED);
  const lost = voidStarts('automatic');
  planVitest(home, repo, [...lost, { exit: 0 }, { exit: 0 }]);
  const restore = savedTool(home);
  const first = { ...quick(1), obligation: 'automatic' };
  check(first);
  restore();
  const passed = check(first, { FIXTURE_SETTING: 'another' });

  const next = check({ ...quick(2), obligation: 'automatic' });

  expect([passed, next]).toEqual([0, 0]);
  expect(runCount(home)).toBe(lost.length + 2);
}, 40000);

test.each(['attempt', 'tool'])(
  'follows the first shared result of a linked request after its %s changed',
  async (changed) => {
    const { home, repo, quick, check } = await isolated('beads-ui', INSTALLED);
    planVitest(home, repo, [{ exit: 0 }, { exit: 0 }]);
    const linked = { ...quick(2), obligation: 'automatic' };
    check({ ...quick(1), obligation: 'automatic' });
    check(linked);
    if (changed === 'tool') {
      fs.appendFileSync(path.join(home, 'bin', 'vitest'), '// changed\n');
    }

    const again = check(
      linked,
      changed === 'attempt' ? { BDUI_ATTEMPT_ID: 'next' } : {}
    );

    expect(again).toBe(0);
    expect(runCount(home)).toBe(1);
  },
  40000
);

test.each(['tool', 'environment', 'common runner'])(
  'does not reuse a shared success for a new request with another %s',
  async (changed) => {
    const { home, repo, quick, check } = await isolated('beads-ui', INSTALLED);
    planVitest(home, repo, [{ exit: 0 }, { exit: 0 }]);
    check({ ...quick(1), obligation: 'automatic' });
    if (changed === 'tool') {
      fs.appendFileSync(path.join(home, 'bin', 'vitest'), '// changed\n');
    } else if (changed === 'common runner') {
      frontHost(home, '');
    }

    const next = check(
      { ...quick(2), obligation: 'automatic' },
      changed === 'environment' ? { FIXTURE_SETTING: 'another' } : {}
    );

    expect(next).toBe(0);
    expect(runCount(home)).toBe(2);
  },
  40000
);

/**
 * Start the process of a Worker session before its request exists, so that the
 * request can name it as the owner. It runs one foreground check and then
 * lives on, because only a live session can land or go on implementing.
 */
async function workerProcess() {
  const { inspectProcess } = await import('./process-controller.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-worker-'));
  onTestFinished(() => removeTempDir(dir));
  const input = path.join(dir, 'run');
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    const fs=require('fs'),input=process.argv[1];
    while(!fs.existsSync(input))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
    const {argv,cwd,env}=JSON.parse(fs.readFileSync(input,'utf8'));
    const run=require('child_process').spawnSync(process.execPath,argv,{cwd,env});
    fs.writeFileSync(input+'.stdout',run.stdout,{mode:0o600});
    fs.writeFileSync(input+'.ended',String(run.status));
    fs.renameSync(input+'.ended',input+'.exit');
    setInterval(()=>{},1000);
  `,
      input
    ],
    { detached: true, stdio: 'ignore' }
  );
  onTestFinished(() => {
    process.kill(-Number(child.pid), 'SIGKILL');
  });
  const { pgid, started_at } = inspectProcess(Number(child.pid));
  return {
    pid: Number(child.pid),
    stdout: input + '.stdout',
    /**
     * Hand the check over, let its held run end once the scheduler took it,
     * and return every phase the handoff went through with the final exit.
     *
     * @param {string} home
     * @param {string} repo
     * @param {NodeJS.ProcessEnv} env
     * @param {Record<string,unknown>} extra
     * @param {boolean} [during] - End the run inside the next inspection, after
     * that one read the check as running.
     */
    async handOff(home, repo, env, extra, during = false) {
      const { inspectHandoffs, resumeVerification } =
        await import('./verification-handoff.js');
      vi.stubEnv('HOME', home);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const attempt = {
        repo,
        status: 'running',
        attempt_id: 'worker',
        bead_id: 'UI-1',
        process_identity: { pid: child.pid, pgid, started_at },
        ...extra
      };
      fs.writeFileSync(
        input + '.next',
        JSON.stringify({
          argv: [RUNNER, 'test', 'vitest', 'run'],
          cwd: repo,
          env: {
            ...env,
            BDUI_ATTEMPT_ID: 'worker',
            WORKFLOW_REPO_ROOT: repo,
            WORKFLOW_BEAD_ID: 'UI-1'
          }
        })
      );
      fs.renameSync(input + '.next', input);
      const go = path.join(home, 'go');
      /** @type {string[]} */
      const phases = [];
      let done = '';
      async function owned() {
        if (done && !fs.existsSync(go)) {
          fs.writeFileSync(go, '');
          await vi.waitFor(() => expect(fs.existsSync(done)).toBe(true), {
            timeout: 20000
          });
        }
        return { ok: true, path: repo };
      }
      await vi.waitFor(
        async () => {
          for (const row of await inspectHandoffs(
            repo,
            { worker: attempt },
            owned,
            () => true,
            () => {}
          )) {
            if (row.phase !== phases.at(-1)) {
              phases.push(row.phase);
            }
            if (row.phase === 'running' && during) {
              done = row.journal + '.done';
            } else if (row.phase === 'running') {
              fs.writeFileSync(go, '');
            } else if (row.phase === 'return') {
              resumeVerification(row.file, row.journal);
            }
          }
          expect(fs.existsSync(input + '.exit')).toBe(true);
        },
        { timeout: 30000, interval: 200 }
      );
      return {
        phases,
        exit: Number(fs.readFileSync(input + '.exit', 'utf8'))
      };
    }
  };
}

test.each([
  ['between two inspections', false],
  ['during an inspection', true]
])(
  'returns a Worker to its landing on the original turn after a second run passed %s',
  async (_name, during) => {
    const worker = await workerProcess();
    const { env, home, repo, host, quick } = await isolated(
      'beads-ui',
      INSTALLED
    );
    planVitest(home, repo, [
      { exit: 0, run: HELD + TOOL_CHANGED },
      { exit: 0 }
    ]);
    const direct = {
      ...quick(1),
      owner: 'worker',
      attempt_id: 'worker',
      bead_id: 'UI-1'
    };
    await host.call('submit', direct);
    const { fence } = await host.call('claim', direct);
    const turn = { ...direct, fence };
    const request = {
      ...direct,
      route: 'check',
      stage: 'pre-handoff',
      request_id: 'final',
      obligation: 'automatic',
      owner_pid: worker.pid,
      handoff: true,
      turn
    };
    const file = path.join(home, 'request');
    fs.writeFileSync(file, JSON.stringify(request), { mode: 0o600 });

    const { phases, exit } = await worker.handOff(
      home,
      repo,
      { ...env, VERIFICATION_QUEUE_FILE: file },
      { quickfix_lane: true, target_base: 'main' },
      during
    );

    expect(exit).toBe(0);
    expect(runCount(home)).toBe(2);
    expect(phases.at(-1)).toBe('push');
    expect(await host.call('status', turn)).toMatchObject({
      state: 'held',
      fence
    });
    expect(await host.call('result', request)).toMatchObject({
      state: 'finished',
      attempts: 1,
      exit: 0
    });
  },
  60000
);

test('returns a Worker to its implementation after its shared check passed a second run', async () => {
  const worker = await workerProcess();
  const { env, home, repo, host, descriptor, helper, receipt } =
    await approvedCheck('worker', true, {
      owner: 'worker',
      owner_pid: worker.pid,
      handoff: true
    });
  planVitest(home, repo, [{ exit: 0, run: HELD + TOOL_CHANGED }, { exit: 0 }]);

  const { phases, exit } = await worker.handOff(
    home,
    repo,
    { ...env, VERIFICATION_QUEUE_FILE: receipt.file },
    { worker_decision: { version: 1 } }
  );
  const sha256 = createHash('sha256')
    .update(fs.readFileSync(worker.stdout))
    .digest('hex');
  const evidence = path.join(home, 'evidence.json');
  fs.writeFileSync(
    evidence,
    JSON.stringify({
      ticket: receipt.ticket,
      generation: 1,
      candidate: descriptor.candidate,
      command: ['vitest', 'run'],
      exit,
      capture: worker.stdout,
      sha256
    }),
    { mode: 0o600 }
  );
  const verdict = helper(['--result', evidence]);

  expect(exit).toBe(0);
  expect(runCount(home)).toBe(2);
  expect(phases.at(-1)).toBe('return');
  expect(
    await host.call('result', { ...descriptor, include_shared: true })
  ).toMatchObject({
    state: 'paused',
    used_attempts: 1,
    shared_result: { exit: 0, attempts: 1, capture_sha256: sha256 }
  });
  expect(verdict).toMatchObject({ action: 'passed', generation: 1 });
}, 60000);

/**
 * Put the declaration on the remote base before preparing a new candidate.
 *
 * @param {Awaited<ReturnType<typeof isolated>>} fixture
 */
function declareFailure({ repo, git }) {
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.writeFileSync(
    path.join(repo, 'scripts/verification-inputs.json'),
    JSON.stringify({
      version: 1,
      common: ['package.json'],
      tests: { 'old.test.js': ['input'] }
    })
  );
  fs.writeFileSync(path.join(repo, 'old.test.js'), '');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git('add', '.');
  git('commit', '-m', 'base with known failure');
  git('push', 'origin', 'HEAD:main');
}

/**
 * @param {string} home
 * @param {string} repo
 */
function failOnBoth(home, repo) {
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const run = `const file = process.env.VERIFICATION_MODULES_FILE;
    const record=JSON.parse(fs.readFileSync(file,'utf8'));
    for(const item of record.modules){
      item.file=process.cwd()+'/'+item.file.split('/').at(-1);
      item.errors=[{test:'case',message:'same',diff:'same diff'}];
    }
    record.advisories=['warning: advisory: fixture'];
    fs.writeFileSync(file,JSON.stringify(record));
    console.log('fixture');`;
  planVitest(home, repo, [
    {
      exit: 1,
      states: { 'old.test.js': 'failed', 'other.test.js': 'passed' },
      run
    },
    { exit: 1, states: { 'old.test.js': 'failed' }, run },
    { exit: 1, states: { 'old.test.js': 'failed' }, run }
  ]);
}

test.skipIf(!rounds_supported).each([false, true])(
  'binds the baseline to a Worker round (shared=%s)',
  async (shared) => {
    const fixture = await isolated('beads-ui', INSTALLED);
    declareFailure(fixture);
    failOnBoth(fixture.home, fixture.repo);
    fs.writeFileSync(path.join(fixture.repo, 'change'), 'new');
    fixture.git('add', 'change');
    const { launch, home } = await approvedCheck(
      'attempt-round',
      shared,
      {},
      fixture
    );

    const result = launch();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('warning: baseline: old.test.js');
    expect(runCount(home)).toBe(3);
  },
  40000
);

test.each([false, true])(
  'keeps a failure outside a bound round (base=%s)',
  async (with_base) => {
    const fixture = await isolated('beads-ui', INSTALLED);
    declareFailure(fixture);
    failOnBoth(fixture.home, fixture.repo);
    fs.writeFileSync(path.join(fixture.repo, 'change'), 'new');
    const request = fixture.quick(1);

    const exit = fixture.check({
      ...request,
      // The host takes a target only together with its base.
      ...(with_base
        ? {}
        : { base_sha: undefined, remote: undefined, branch: undefined })
    });

    expect(exit).toBe(1);
    expect(runCount(fixture.home)).toBe(2);
  },
  30000
);

/**
 * Run the checks of one approved PR through the installed host, taking its
 * landing turn as often as a test needs.
 *
 * @param {boolean} [with_failure]
 */
async function landing(with_failure = false) {
  const { createLandingTurns, operationTurn, operationContext, LandingIssue } =
    await import('./verification-turns.js');
  const { digest, privateRecord, savePrivate } =
    await import('./verification-queue.js');
  const fixture = await isolated('beads-ui', INSTALLED);
  if (with_failure) {
    declareFailure(fixture);
  }
  const { home, env, git, host, repo, candidate, tip } = fixture;
  const checkout = path.join(home, 'verification');
  const target = candidate(1);
  git('worktree', 'add', '--detach', checkout, target.base_sha);
  if (with_failure) {
    fs.writeFileSync(path.join(checkout, 'change'), 'squashed');
    git('-C', checkout, 'add', 'change');
  }
  const tree = git('-C', checkout, 'write-tree');
  const clock = { now: Date.now, sleep: async () => {} };
  /** @param {Record<string,unknown>} [extra] */
  const acquire = (extra = {}) =>
    createLandingTurns(repo, host, clock).acquire({
      ...target,
      base_sha: tip(),
      authority_key: 'approval',
      approved_head_sha: target.head_sha,
      refresh: async () => tip(),
      ...extra
    });
  /**
   * @param {string} file
   * @param {string} request_id
   * @param {string} kind
   * @param {string[]} options
   */
  function start(file, request_id, kind, options) {
    const command = ['vitest', kind === 'test' ? 'run' : kind, ...options];
    const result = spawnSync(process.execPath, [RUNNER, kind, ...command], {
      cwd: checkout,
      env: {
        ...env,
        VERIFICATION_REQUEST_ID: request_id,
        VERIFICATION_RUN_ID: request_id,
        VERIFICATION_PR_CONTEXT: file,
        VERIFICATION_ATTEMPT_ID: 'attempt',
        VERIFICATION_BEAD_ID: target.bead_id,
        REPO_OPS_TARGET_SHA: target.head_sha,
        REPO_OPS_TARGET_BASE: target.branch
      },
      encoding: 'utf8',
      timeout: 20000
    });
    output.push(result.stdout);
    return result.status;
  }
  /**
   * @param {string} id
   * @param {Awaited<ReturnType<typeof acquire>>} turn
   * @param {Record<string,unknown>} [extra]
   */
  async function open(id, turn, extra = {}) {
    operationTurn(
      id,
      { token: turn.token, checkout, tree, priority_required: true },
      host
    );
    const file = String(
      await operationContext(
        id,
        {
          repo_id: repo,
          deploy_worktree: checkout,
          attempt_id: 'attempt',
          target_sha: target.head_sha,
          target_base: target.branch,
          effective_base_sha: turn.token.base_sha,
          target_tree: tree,
          subjects: [{ bead_id: target.bead_id, merged_sha: target.head_sha }],
          ...extra
        },
        host
      )
    );
    const { reference } = privateRecord(file);
    return {
      turn,
      file,
      request_id: reference.request_id,
      /**
       * @param {string} kind
       * @param {string[]} options
       */
      run: (kind, ...options) =>
        start(file, reference.request_id, kind, options),
      /** @param {string} kind */
      row: (kind) =>
        host.call('status', {
          version: 1,
          owner: turn.token.owner,
          request_id: reference.request_id + '/' + kind
        })
    };
  }
  /** @param {string} id */
  const take = async (id) => open(id, await acquire());
  /** @param {Awaited<ReturnType<typeof acquire>>} turn */
  const lose = (turn) => turn.recover(new LandingIssue('landing_read_failed'));
  /** Move the remote base without touching the PR head. */
  function moveBase() {
    git('commit', '--allow-empty', '-m', 'competitor');
    git('push', 'origin', 'HEAD:main');
    git('-C', checkout, 'checkout', '--detach', tip());
    return new LandingIssue('landing_base_moved', tip());
  }
  /** Give the next run a fresh checkout, as the Worker does after each end. */
  function renewCheckout() {
    git('worktree', 'remove', '--force', checkout);
    git('worktree', 'add', '--detach', checkout, tip());
  }
  /**
   * Bind the full check with room for another run, as an original request can.
   *
   * @param {any} token
   * @param {string} id
   */
  async function allowTwoRuns(token, id) {
    const request = {
      ...token,
      owner_pid: process.pid,
      route: 'check',
      turn: token,
      stage: 'repo-ops-test',
      attempt_limit: 2,
      attempt_id: 'attempt',
      request_id: id + '/test'
    };
    await host.call('submit', request);
    savePrivate(
      path.join(host.directory, digest(request.request_id) + '.binding'),
      {
        owner: request.owner,
        stage: request.stage,
        scope: request.scope,
        kind: request.kind,
        worktree: request.worktree,
        bead_id: request.bead_id,
        turn: token.request_id,
        target: request.remote,
        branch: request.branch,
        obligation: null
      }
    );
  }
  /** @type {string[]} */
  const output = [];
  if (with_failure) {
    failOnBoth(home, checkout);
  } else {
    planVitest(home, checkout, Array(4).fill({ exit: 0 }));
  }
  return {
    output,
    home,
    host,
    checkout,
    target,
    acquire,
    open,
    take,
    lose,
    moveBase,
    renewCheckout,
    allowTwoRuns,
    startRetry: (/** @type {string} */ file, /** @type {string} */ id) =>
      start(file, id + '/retry', 'test', []),
    runOf: (/** @type {string} */ file, /** @type {string} */ kind) =>
      start(file, privateRecord(file).reference.request_id, kind, []),
    start: (
      /** @type {string} */ id,
      /** @type {any} */ token,
      /** @type {string} */ kind
    ) =>
      start(
        operationTurn(
          id,
          { token, checkout, tree, priority_required: true },
          host
        ).file,
        id,
        kind,
        []
      )
  };
}

test('lands on a turn acquired again without running its finished checks again', async () => {
  const { home, host, target, take, lose } = await landing();
  const first = await take('one');
  expect([first.run('typecheck'), first.run('test')]).toEqual([0, 0]);
  await lose(first.turn);

  const second = await take('two');
  const again = [second.run('typecheck'), second.run('test')];
  await second.turn.checked(
    { operation_id: 'two' },
    {
      operation_id: 'two',
      state: 'succeeded',
      head_sha: target.head_sha,
      effective_base_sha: target.base_sha
    }
  );
  await second.turn.begin();

  expect(again).toEqual([0, 0]);
  expect(runCount(home)).toBe(2);
  expect(second.turn.token.fence).toBeGreaterThan(first.turn.token.fence);
  expect(await second.row('test')).toMatchObject({ attempts: 1, exit: 0 });
  expect(await host.call('status', second.turn.token)).toMatchObject({
    state: 'writing'
  });
}, 60000);

test('reuses finished PR checks after the turn is lost twice', async () => {
  const { home, take, lose, output } = await landing();
  const first = await take('one');
  first.run('typecheck');
  first.run('test');
  await lose(first.turn);
  await lose((await take('two')).turn);

  const third = await take('three');

  expect([third.run('typecheck'), third.run('test')]).toEqual([0, 0]);
  expect(output.at(-2)).not.toContain('warning items unavailable');
  expect(output.at(-1)).toContain(
    'verification: warn: warning items unavailable'
  );
  expect(runCount(home)).toBe(2);
}, 60000);

test('asks the host about each finished PR check with its own command', async () => {
  const { host, take, lose } = await landing();
  const first = await take('one');
  first.run('typecheck');
  first.run('test', '--reporter=/fixture/progress.mjs');
  await lose(first.turn);
  const call = host.call;
  /** @type {any[]} */
  const asked = [];
  host.call = (action, data) => {
    if (action === 'adopt-result') {
      asked.push(data.required_check);
    }
    return call(action, data);
  };

  await take('two');

  /** @param {string[]} command */
  const sha256 = (...command) =>
    createHash('sha256')
      .update(
        '[[' +
          [process.execPath, RUNNER, 'managed-child', ...command]
            .map((arg) => JSON.stringify(arg))
            .join(', ') +
          ']]'
      )
      .digest('hex');
  expect(asked).toEqual([
    {
      stage: 'repo-ops-typecheck',
      command_sha256: sha256('vitest', 'typecheck')
    },
    {
      stage: 'repo-ops-test',
      command_sha256: sha256(
        'vitest',
        'run',
        '--reporter=/fixture/progress.mjs'
      )
    }
  ]);
}, 60000);

test('reuses a finished PR check that names the same reporters', async () => {
  const reporters = [
    '--reporter=default',
    '--reporter=./node_modules/.repo-ops-verify/progress.mjs'
  ];
  const { home, take, lose } = await landing();
  const first = await take('one');
  first.run('test', ...reporters);
  await lose(first.turn);
  const second = await take('two');

  const again = second.run('test', ...reporters);

  expect(again).toBe(0);
  expect(runCount(home)).toBe(1);
}, 60000);

test.each(['reporter', 'maxWorkers'])(
  'refuses a finished PR check for a command with another --%s',
  async (option) => {
    const { home, take, lose } = await landing();
    const first = await take('one');
    first.run('test', '--' + option + '=1');
    await lose(first.turn);
    const second = await take('two');

    const again = second.run('test', '--' + option + '=2');

    expect(again).toBe(125);
    expect(runCount(home)).toBe(1);
  },
  60000
);

test('reuses a finished full PR check whose result was never confirmed', async () => {
  const { home, host, take, lose, output, target } = await landing(true);
  frontHost(
    home,
    `if sys.argv[1:3] == ['queue', 'result'] and (home / 'unconfirmed').exists():
    sys.exit(2)`
  );
  fs.writeFileSync(path.join(home, 'unconfirmed'), '');
  const first = await take('one');
  const missed = first.run('test');
  const finished = await first.row('test');
  fs.unlinkSync(path.join(home, 'unconfirmed'));
  await lose(first.turn);

  const second = await take('two');
  const before = (await host.history()).warning_items;
  const again = second.run('test');

  expect(missed).toBe(125);
  expect(finished).toMatchObject({ state: 'finished', exit: 0 });
  expect(finished.confirmed_ms ?? null).toBeNull();
  expect(again).toBe(0);
  expect(runCount(home)).toBe(3);
  expect(output.at(-1)).toContain(
    [
      'warnings: 2 (retried=0 baseline=1 advisory=1)',
      'warning: baseline: old.test.js fails the same way on base ' +
        target.base_sha.slice(0, 12),
      'warning: advisory: fixture'
    ].join('\n')
  );
  expect((await host.history()).warning_items).toEqual(before);
}, 60000);

test('drops a finished short PR check whose result was never confirmed', async () => {
  const { home, take, lose } = await landing();
  frontHost(
    home,
    `if sys.argv[1:3] == ['queue', 'result'] and (home / 'unconfirmed').exists():
    sys.exit(2)`
  );
  fs.writeFileSync(path.join(home, 'unconfirmed'), '');
  const first = await take('one');
  first.run('typecheck');
  fs.unlinkSync(path.join(home, 'unconfirmed'));
  first.run('test');
  await lose(first.turn);

  const next = take('two');

  await expect(next).rejects.toMatchObject({ code: 'landing_check_exhausted' });
  expect(runCount(home)).toBe(2);
}, 60000);

test('checks a PR again after its base moved past a finished check', async () => {
  const { home, take, moveBase, allowTwoRuns, acquire, open } = await landing();
  const turn = await acquire();
  const first = await open('one', turn);
  await allowTwoRuns(turn.token, 'one');
  expect(first.run('test')).toBe(0);
  await turn.recover(moveBase());
  const second = await take('two');

  const again = second.run('test');

  expect(again).toBe(0);
  expect(runCount(home)).toBe(2);
  expect(await second.row('test')).toMatchObject({ attempts: 2, exit: 0 });
}, 60000);

test('drops a finished PR check after the same check failed later', async () => {
  const { home, checkout, take, lose, acquire, start } = await landing();
  planVitest(home, checkout, [{ exit: 0 }, { exit: 1 }]);
  const first = await take('one');
  first.run('test');
  await lose(first.turn);
  const other = await acquire();
  expect(start('later', other.token, 'test')).toBe(1);
  await other.release();

  const next = take('two');

  await expect(next).rejects.toMatchObject({ code: 'landing_check_exhausted' });
  expect(runCount(home)).toBe(2);
}, 60000);

test('drops a finished short PR check whose full check never ran', async () => {
  const { home, take, lose } = await landing();
  const first = await take('one');
  first.run('typecheck');
  await lose(first.turn);

  const next = take('two');

  await expect(next).rejects.toMatchObject({ code: 'landing_check_exhausted' });
  expect(runCount(home)).toBe(1);
}, 60000);

test.each(['does not offer', 'rejects'])(
  'keeps the spent PR check when the host %s a result lookup',
  async (reply) => {
    const { home, host, take, lose } = await landing();
    const first = await take('one');
    first.run('test');
    await lose(first.turn);
    const { call, supports } = host;
    /** @type {string[]} */
    const asked = [];
    host.supports = async (feature) =>
      (reply === 'rejects' || feature !== 'adopt') && supports(feature);
    host.call = async (action, data) => {
      if (action === 'adopt-result') {
        asked.push(action);
        throw new Error('verification queue unavailable');
      }
      return call(action, data);
    };

    const next = take('two');

    await expect(next).rejects.toMatchObject({
      code: 'landing_check_exhausted'
    });
    expect(asked.length > 0).toBe(reply === 'rejects');
    expect(runCount(home)).toBe(1);
  },
  60000
);

test('opens the next approved round after a turn that reused its checks failed', async () => {
  const { home, target, take, lose, acquire, open } = await landing();
  const first = await take('one');
  first.run('test');
  await lose(first.turn);
  const second = await take('two');
  second.run('test');
  await second.turn.checked(
    { operation_id: 'two' },
    {
      operation_id: 'two',
      state: 'failed',
      reason: 'script_failed',
      head_sha: target.head_sha,
      effective_base_sha: target.base_sha
    }
  );
  await second.turn.release();
  const turn = await acquire({
    authority_key: 'approval-2',
    progress: { operation_id: 'two', related_sha256: '2'.repeat(64) }
  });
  const third = await open('three', turn, { retry_of: 'two' });

  const again = third.run('test');

  expect(again).toBe(0);
  expect(runCount(home)).toBe(2);
}, 60000);

/**
 * Settle the operation whose script ended with this exit, as the Worker does.
 *
 * @param {string} home
 * @param {Awaited<ReturnType<typeof landing>>['target']} target
 * @param {string} id
 * @param {number|null} exit
 */
async function settleVerify(home, target, id, exit) {
  const { createRepoOperationCoordinator } =
    await import('./repo-operation-coordinator.js');
  const { createQueueStore } = await import('./queue-store.js');
  const { createLockManager } = await import('./locks.js');
  vi.stubEnv('HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { repo, head_sha, base_sha, bead_id, branch } = target;
  const store = createQueueStore({
    filePathFor: () => path.join(home, 'queue.json')
  });
  store.ensureRepoOperation(repo, {
    operation_id: id,
    attempt_id: id,
    repo_id: repo,
    kind: 'verify',
    subjects: [{ bead_id, merged_sha: head_sha }],
    effective_base_sha: base_sha,
    target_base: branch,
    target_sha: head_sha,
    verify_head_sha: head_sha,
    verify_stage: 'pre_merge',
    verify_turn_required: true,
    script_mode: '100755',
    script_blob_sha: 'd'.repeat(40)
  });
  store.startRepoOperation(repo, {
    operation_id: id,
    attempt_id: id,
    process_identity: { pid: 2, pgid: 2, started_at: 1 },
    log_path: path.join(home, 'operation.log')
  });
  const checkout = path.join(home, 'verification');
  const tree_sha = execFileSync('git', ['write-tree'], {
    cwd: checkout,
    encoding: 'utf8'
  }).trim();
  /** @type {import('vitest').Mock<(input: any) => object>} */
  const start = vi.fn(() => ({
    ok: true,
    process_identity: { pid: 3, pgid: 3, started_at: 3 },
    log_path: path.join(home, 'operation.log')
  }));
  const coordinator = createRepoOperationCoordinator({
    workspace: repo,
    repo,
    store,
    locks: createLockManager(),
    gitRun: async (args) => ({
      code: 0,
      stdout:
        args[0] === 'show'
          ? '[verify]\nscript = "repo-ops/script/verify"'
          : args[0] === 'ls-tree'
            ? `100755 blob ${'d'.repeat(40)}\t${args.at(-1)}`
            : '',
      stderr: ''
    }),
    resolveBase: async () => ({
      ok: true,
      base: branch,
      declared: true,
      remote: 'origin',
      remote_ref: 'refs/remotes/origin/' + branch,
      base_oid: base_sha,
      local_only: false
    }),
    runner: /** @type {never} */ ({
      start,
      readMarker: () => ({
        exit_code: exit,
        raw_exit_code: exit,
        signal: null,
        started_at: 1,
        finished_at: 2
      }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'gone' }) }
    }),
    transition: /** @type {never} */ ({
      reclaim: () => {},
      materialize: async () => ({ ok: true, path: path.join(home, 'script') })
    }),
    verifyCheckout: /** @type {never} */ ({
      materialize: async () => ({ ok: true, path: checkout, tree_sha }),
      cleanup: async () => {}
    })
  });
  await coordinator.reconcile(repo);
  return { coordinator, start };
}

test.each(['run record', 'request'])(
  'holds the operation of a PR check that never got a seat by its %s',
  async (evidence) => {
    const { home, host, target, take } = await landing();
    takeSeats(home);
    const first = await take('one');

    const exit = first.run('test');
    if (evidence === 'request') {
      fs.rmSync(
        path.join(home, '.local/state/verification-resources/v1/runs'),
        { recursive: true }
      );
    }
    const { coordinator } = await settleVerify(home, target, 'one', exit);
    const operation = coordinator.observe('one');

    expect(exit).toBe(124);
    expect(runCount(home)).toBe(0);
    expect(await first.row('test')).toMatchObject({
      state: 'paused',
      reason: 'seat_wait',
      attempts: 0
    });
    expect(await host.call('status', first.turn.token)).toMatchObject({
      state: 'paused',
      reason: 'check_seat_wait'
    });
    expect(operation).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'seat_wait_expired',
      retry: null
    });
  },
  60000
);

test('continues a held PR check on the turn acquired again for a person', async () => {
  const { home, take, acquire, open } = await landing();
  const free = takeSeats(home);
  const first = await take('one');
  expect(first.run('typecheck')).toBe(124);
  const held = await first.row('typecheck');
  free();

  const second = await open('two', await acquire(), {
    resubmit_id: 'answer-1'
  });
  const exits = [second.run('typecheck'), second.run('test')];

  expect(exits).toEqual([0, 0]);
  expect(second.turn.token.fence).toBeGreaterThan(first.turn.token.fence);
  expect(await second.row('typecheck')).toMatchObject({
    ticket: held.ticket,
    state: 'finished',
    attempts: 1
  });
  expect(runCount(home)).toBe(2);
}, 60000);

test('installs again for a person whose held PR check follows an installation', async () => {
  const { home, checkout, take, acquire, open, renewCheckout } =
    await landing();
  const installed = path.join(checkout, 'node_modules');
  const install = {
    exit: 0,
    run: `fs.mkdirSync(${JSON.stringify(installed)})`
  };
  planVitest(home, checkout, [install, install, { exit: 0 }]);
  const first = await take('one');
  expect(first.run('install')).toBe(0);
  const free = takeSeats(home);
  expect(first.run('test')).toBe(124);
  free();
  renewCheckout();

  const second = await open('two', await acquire(), {
    resubmit_id: 'answer-1'
  });
  second.run('install');
  const ready = fs.existsSync(installed);
  const exit = second.run('test');

  expect(ready).toBe(true);
  expect(exit).toBe(0);
  expect(runCount(home)).toBe(3);
}, 60000);

test('keeps the new requests of one retry when its turn is lost', async () => {
  const { home, take, lose, acquire, open } = await landing();
  const first = await take('one');
  first.run('typecheck');
  const free = takeSeats(home);
  first.run('test');
  free();
  const answer = { resubmit_id: 'answer-1' };
  const second = await open('two', await acquire(), answer);
  second.run('typecheck');
  second.run('test');
  await lose(second.turn);

  const third = await open('three', await acquire(), answer);
  const exits = [third.run('typecheck'), third.run('test')];

  expect(exits).toEqual([0, 0]);
  expect(third.request_id).toBe('two');
  expect(runCount(home)).toBe(3);
}, 60000);

test('starts no new requests by itself after a continued PR check ran', async () => {
  const { home, take, lose, acquire, open } = await landing();
  const free = takeSeats(home);
  expect((await take('one')).run('typecheck')).toBe(124);
  free();
  const answer = { resubmit_id: 'answer-1' };
  const second = await open('two', await acquire(), answer);
  expect(second.run('typecheck')).toBe(0);
  await lose(second.turn);

  const next = open('three', await acquire(), answer);

  await expect(next).rejects.toMatchObject({ code: 'landing_check_exhausted' });
  expect(second.request_id).toBe('one');
  expect(runCount(home)).toBe(1);
}, 60000);

test('starts over for a person whose script retry was held after a finished check', async () => {
  const { home, acquire, open, startRetry } = await landing();
  const first = await open('one', await acquire());
  expect(first.run('typecheck')).toBe(0);
  const free = takeSeats(home);
  expect(startRetry(first.file, 'one')).toBe(124);
  free();

  const second = await open('two', await acquire(), {
    resubmit_id: 'answer-1'
  });
  const exits = [second.run('typecheck'), second.run('test')];

  expect(exits).toEqual([0, 0]);
  expect(second.request_id).toBe('two');
  expect(runCount(home)).toBe(3);
}, 60000);

test('starts over for a person whose held dotfiles check follows a finished one', async () => {
  const { createLandingTurns, operationTurn, operationContext } =
    await import('./verification-turns.js');
  const { privateRecord } = await import('./verification-queue.js');
  const { env, home, repo, git, host, candidate, tip } = await isolated(
    'dotfiles',
    INSTALLED
  );
  const target = candidate(1);
  const tree = git('write-tree');
  const acquire = () =>
    createLandingTurns(repo, host).acquire({
      ...target,
      authority_key: 'approval',
      approved_head_sha: target.head_sha,
      refresh: async () => tip()
    });
  /**
   * @param {string} id
   * @param {Awaited<ReturnType<typeof acquire>>} turn
   * @param {Record<string,unknown>} [extra]
   */
  async function open(id, turn, extra = {}) {
    operationTurn(
      id,
      { token: turn.token, checkout: repo, tree, priority_required: true },
      host
    );
    const file = await operationContext(
      id,
      {
        repo_id: repo,
        deploy_worktree: repo,
        attempt_id: 'attempt',
        target_sha: target.head_sha,
        target_base: target.branch,
        effective_base_sha: target.base_sha,
        target_tree: tree,
        subjects: [{ bead_id: target.bead_id, merged_sha: target.head_sha }],
        ...extra
      },
      host
    );
    return privateRecord(String(file)).reference;
  }
  /**
   * @param {any} token
   * @param {string} request_id
   * @param {string} stage
   * @param {string} scope
   */
  function start(token, request_id, stage, scope) {
    const file = path.join(home, stage + '.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...token,
        route: 'check',
        turn: { ...token, head: target.head_sha },
        attempt_id: 'attempt',
        request_id: request_id + '/' + stage,
        stage,
        scope
      }),
      { mode: 0o600 }
    );
    return spawnSync(
      host.path,
      [
        ...['run', '--workspace', 'dotfiles', '--kind', 'test'],
        ...['--scope', scope, '--run-id', request_id + '/' + stage],
        ...['--request-id', request_id + '/' + stage, '--requested', '1'],
        ...['--queue-file', file, '--', 'true']
      ],
      { cwd: repo, env, encoding: 'utf8', timeout: 20000 }
    ).status;
  }
  const first = await acquire();
  const { request_id } = await open('one', first);
  expect(start(first.token, request_id, 'bd-release-tier', 'full')).toBe(0);
  const free = takeSeats(home);
  expect(start(first.token, request_id, 'bd-release-guard', 'short')).toBe(124);
  free();
  await first.release();
  const second = await acquire();

  const reference = await open('two', second, { resubmit_id: 'answer-1' });
  const exits = [
    start(second.token, reference.request_id, 'bd-release-tier', 'full'),
    start(second.token, reference.request_id, 'bd-release-guard', 'short')
  ];

  expect(reference.request_id).toBe('two');
  expect(exits).toEqual([0, 0]);
}, 60000);

test.each([
  ['runs a held PR check for the click of a person', [], 3, 0, 1],
  [
    'runs a held PR check that follows a finished one for the click of a person',
    ['typecheck'],
    3,
    0,
    2
  ],
  ['keeps a held PR check closed without a click', [], undefined, 124, 0]
])(
  '%s after its base moved',
  async (_name, finished, retry_requested_at, expected, runs) => {
    const { home, target, take, acquire, moveBase, runOf } = await landing();
    const first = await take('one');
    finished.forEach((kind) => first.run(kind));
    const free = takeSeats(home);
    const { coordinator, start } = await settleVerify(
      home,
      target,
      'one',
      first.run('test')
    );
    free();
    moveBase();
    const turn = await acquire();

    const { ok } = await coordinator.ensureVerify({
      turn,
      repo: target.repo,
      origin: 'origin',
      target_base: target.branch,
      base_sha: turn.token.base_sha,
      head_sha: target.head_sha,
      bead_id: target.bead_id,
      pr_number: 1,
      pr_url: target.pr_url,
      script_path: 'repo-ops/script/verify',
      retry_requested_at
    });
    const exit = runOf(start.mock.calls[0][0].verification_turn, 'test');

    expect(ok).toBe(true);
    expect(turn.token.base_sha).not.toBe(target.base_sha);
    expect(exit).toBe(expected);
    expect(runCount(home)).toBe(runs);
  },
  60000
);

test('gives a new approval of a held PR check requests of their own', async () => {
  const { home, take, acquire, open } = await landing();
  const free = takeSeats(home);
  const first = await take('one');
  expect(first.run('test')).toBe(124);
  free();

  const turn = await acquire({
    authority_key: 'approval-2',
    manual_key: 'click-2'
  });
  const second = await open('two', turn);
  const exit = second.run('test');

  expect(exit).toBe(0);
  expect(turn.token.request_id).not.toBe(first.turn.token.request_id);
  expect(await second.row('test')).toMatchObject({ attempts: 1, exit: 0 });
  expect(await first.row('test')).toMatchObject({
    state: 'paused',
    reason: 'seat_wait'
  });
}, 60000);

test('runs a PR check of its own after only the script retry was held', async () => {
  const { home, acquire, open, startRetry } = await landing();
  const free = takeSeats(home);
  const first = await open('one', await acquire());
  expect(startRetry(first.file, 'one')).toBe(124);
  free();

  const second = await open('two', await acquire(), {
    resubmit_id: 'answer-1'
  });
  const exit = second.run('test');

  expect(exit).toBe(0);
  expect(runCount(home)).toBe(1);
}, 60000);

test.each([
  ['without a person', undefined],
  ['with an answer it already used', 'answer-1']
])(
  'keeps a held PR check closed %s',
  async (_name, resubmit_id) => {
    const { home, take, acquire, open } = await landing();
    const free = takeSeats(home);
    expect((await take('one')).run('test')).toBe(124);
    if (resubmit_id) {
      const answered = await open('two', await acquire(), { resubmit_id });
      expect(answered.run('test')).toBe(124);
    }
    free();

    const again = await open('three', await acquire(), { resubmit_id });
    const exit = again.run('test');

    expect(exit).toBe(124);
    expect(runCount(home)).toBe(0);
    expect(await again.row('test')).toMatchObject({
      state: 'paused',
      reason: 'seat_wait'
    });
  },
  60000
);

test('leaves the consumer of a shared check that never got a seat waiting', async () => {
  const { home, repo, host, quick, check } = await isolated(
    'beads-ui',
    INSTALLED
  );
  planVitest(home, repo, [{ exit: 0 }]);
  takeSeats(home);
  const request = { ...quick(1), obligation: 'automatic' };

  const exits = [check(request), check(request)];

  expect(exits).toEqual([124, 124]);
  expect(runCount(home)).toBe(0);
  expect(await host.call('status', request)).toMatchObject({
    state: 'waiting',
    attempts: 0
  });
}, 60000);

test('runs a new request beside a shared check that waits for a person', async () => {
  const { home, repo, quick, check } = await isolated('beads-ui', INSTALLED);
  planVitest(home, repo, [{ exit: 0 }]);
  const free = takeSeats(home);
  expect(check({ ...quick(1), obligation: 'automatic' })).toBe(124);
  free();

  const exit = check({ ...quick(2), obligation: 'automatic' });

  expect(exit).toBe(0);
  expect(runCount(home)).toBe(1);
}, 60000);

test('runs a held shared check again on the resubmission of a person', async () => {
  const { home, repo, quick, check } = await isolated('beads-ui', INSTALLED);
  planVitest(home, repo, [{ exit: 0 }]);
  const free = takeSeats(home);
  const request = { ...quick(1), obligation: 'automatic' };
  expect(check(request)).toBe(124);
  free();

  const exit = check(request, { VERIFICATION_RESUBMIT_ID: 'answer-1' });

  expect(exit).toBe(0);
  expect(runCount(home)).toBe(1);
}, 60000);
