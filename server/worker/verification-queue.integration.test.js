import { execFileSync, spawn, spawnSync } from 'node:child_process';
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

/** @param {string} [workspace] */
async function isolated(workspace = 'beads-ui') {
  const { createVerificationQueue } = await import('./verification-queue.js');
  const { createLandingTurns } = await import('./verification-turns.js');
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-turns-'))
  );
  onTestFinished(() => removeTempDir(home));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.symlinkSync(PROVIDER, path.join(home, 'bin', 'verification-resources'));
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
    const requestfile = path.join(home, 'input.json');
    savePrivate(requestfile, {
      ...check,
      turn: { ...first.token, head: git('rev-parse', 'HEAD') }
    });
    const runner = path.resolve(
      import.meta.dirname,
      '../../scripts/run-verification.js'
    );
    const child = spawnSync(
      process.execPath,
      [runner, 'typecheck', process.execPath, '-e', 'console.log("started")'],
      {
        cwd: repo,
        env: {
          ...env,
          ...(unstarted ? { GIT_ALLOW_PROTOCOL: 'none' } : {}),
          VERIFICATION_QUEUE_FILE: requestfile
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
