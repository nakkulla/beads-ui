import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createExternalWaitService } from './external-wait/service.js';
import { createExternalWaitStore } from './external-wait/store.js';
import { resolveExecSettings } from './policy.js';
import { createQueueStore } from './queue-store.js';
import { fixtureAccounts } from './runner/fixture-accounts.js';
import { createScheduler } from './scheduler.js';
import { EXTERNAL_RESUME_PANE_MARKER } from './tmux-launcher.js';

const WS = '/repo';
const WAIT = 'w-0123456789ab';
const AT = '2026-09-21T00:00:00.000Z';
/** @type {string} */
let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'external-resume-'));
  vi.stubEnv('XDG_STATE_HOME', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(root);
});

/** @param {Record<string, any>} [options] */
function fixture(options = {}) {
  const store = createQueueStore({ now: () => 0 });
  const externalWait = {
    ...createExternalWaitStore(),
    onCompletion: options.onCompletion
  };
  /** @type {Record<string, string>} */
  const metadata = { external_wait: WAIT };
  let status = options.status || 'open';
  const bd = {
    snapshotBead: vi.fn(async () => ({
      repo: WS,
      target_base: 'main',
      ready: true,
      blocked: false,
      model: options.model || 'opus',
      effort: 'high',
      route: 'spec_backed',
      labels: [],
      deps: [],
      status,
      workflow_mode: metadata.workflow_mode || null,
      workflow_mode_source: metadata.workflow_mode_source || null,
      ...metadata,
      ...options.snapshot
    })),
    setMetadata: vi.fn(
      async (
        /** @type {string} */ _id,
        /** @type {string} */ key,
        /** @type {string} */ value
      ) => {
        metadata[key] = value;
      }
    ),
    unsetMetadata: vi.fn(
      async (/** @type {string} */ _id, /** @type {string} */ key) => {
        delete metadata[key];
      }
    ),
    readMetadata: vi.fn(
      async (/** @type {string} */ _id, /** @type {string} */ key) =>
        metadata[key] ?? null
    ),
    setStatus: vi.fn(
      async (/** @type {string} */ _id, /** @type {string} */ value) => {
        status = value;
      }
    ),
    readStatus: vi.fn(async () => status)
  };
  const prior = {
    attempt_id: 'origin',
    bead_id: 'B1',
    repo: WS,
    target_base: 'main',
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    speed: 'default',
    session_id: 'prior-session',
    claude_account: 'worker@example.test',
    head_oid: 'b'.repeat(40),
    base_oid: 'a'.repeat(40),
    status: 'waiting',
    cause: 'external_job',
    quickfix_lane: false,
    started_at: 1,
    finished_at: 2,
    pid: null,
    ...options.prior
  };
  if (options.seed_prior !== false) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: prior
    });
  }
  externalWait.insert(WS, {
    wait_id: WAIT,
    root_dir: WS,
    bead_id: 'B1',
    owner: { kind: 'worker', attempt_id: 'origin' },
    worktree: '/wt/B1',
    execution_sha: 'a'.repeat(40),
    stage: 'completing',
    jobs: [
      {
        adapter: 'process',
        pid: 1234,
        workdir: '/wt/B1',
        log_path: '/wt/B1/job.log',
        submitted_at: AT,
        state: 'COMPLETED',
        terminal: {
          exit_code: 0,
          evidence: 'rc=0',
          expected_results: [
            { path: 'result.txt', exists: true, size: 42, mtime: 1000 }
          ],
          recovery_needed: false,
          completed_at: AT
        }
      }
    ],
    completion: {
      digest: 'c'.repeat(64),
      completed_at: AT,
      recovery_needed: false
    },
    ...options.record
  });
  /** @type {any[]} */
  const launches = [];
  const makeRunner = (/** @type {string} */ name) => ({
    name,
    spawn: vi.fn(
      (
        /** @type {any} */ bead,
        /** @type {string} */ cwd,
        /** @type {any} */ settings
      ) => {
        const events = new EventEmitter();
        /** @type {(value: any) => void} */
        let finish = () => {};
        const done = new Promise((resolve) => {
          finish = resolve;
        });
        launches.push({
          bead,
          cwd,
          settings,
          events,
          finish,
          reservation: externalWait.get(WS, WAIT)?.resume
        });
        return {
          pid: 4321,
          process_identity: { pid: 4321, pgid: 4321, started_at: 1 },
          events,
          done,
          kill: vi.fn()
        };
      }
    )
  });
  const worktree = {
    add: vi.fn(async () => ({
      path: '/wt/B1',
      branch: 'B1',
      base_oid: 'a'.repeat(40)
    })),
    remove: vi.fn(async () => ({})),
    pathFor: () => '/wt/B1',
    exists: () => options.worktree_present !== false,
    removeIfDiscardable: vi.fn(async () => ({
      ok: false,
      reason: 'dirty_unique',
      owned: true,
      present: true,
      state: 'unique',
      identity: {
        branch: 'B1',
        worktree_realpath: '/wt/B1',
        head_sha: 'b'.repeat(40),
        base_oid: 'a'.repeat(40)
      },
      ...options.observation
    }))
  };
  const admission = {
    validate: vi.fn(
      async (
        /** @type {any} */ snap,
        /** @type {any} */ _base,
        /** @type {any} */ opts
      ) =>
        Object.hasOwn(snap, 'external_wait') &&
        !opts?.allow_external_wait_resume
          ? { ok: false, reason: 'external_wait' }
          : { ok: true }
    )
  };
  const scheduler = createScheduler({
    ...fixtureAccounts(),
    store,
    externalWait,
    bd,
    worktree: /** @type {any} */ (worktree),
    makeRunner,
    admission,
    execPresetCoordinator: /** @type {any} */ ({
      resolveForDispatch: (
        /** @type {string} */ _ws,
        /** @type {any} */ snap
      ) => ({
        ok: true,
        preset_id: null,
        preset_revision: null,
        exec_preset: null,
        settings: {},
        exec: resolveExecSettings({ bead: snap, defaults: {} })
      })
    }),
    sessionLog: { attach: vi.fn(), ...options.sessionLog },
    verify: {
      verifyPrSubmitted: vi.fn(async () => ({ ok: false, reason: 'no_pr' }))
    },
    fs: { existsSync: () => options.worktree_present !== false },
    resolveSessionFile: () => ({
      locality: options.transcript_present === false ? 'missing' : 'local',
      file: '/transcript',
      last_event_at: 1
    }),
    homeDir: root,
    probePid: () => ({ alive: false }),
    gitRun: vi.fn(async (args) =>
      args.includes('--abbrev-ref')
        ? { code: 0, stdout: 'B1\n', stderr: '' }
        : { code: 1, stdout: '', stderr: '' }
    ),
    now: () => Date.parse(AT),
    ...options.deps
  });
  return {
    scheduler,
    store,
    externalWait,
    bd,
    metadata,
    launches,
    admission,
    worktree
  };
}

/** @param {ReturnType<typeof fixture>} env */
function recordOf(env) {
  return env.externalWait.get(WS, WAIT);
}

/** @param {Record<string, any>} [options] */
function heldAccountFixture(options = {}) {
  const rows = [
    {
      key: 'held@example.com',
      status: 'ok',
      windows: [{ key: '5h', pct: 100 }]
    },
    {
      key: 'ready@example.com',
      status: 'ok',
      windows: [{ key: '5h', pct: 10 }]
    }
  ];
  const env = fixture({
    ...options,
    prior: { claude_account: 'held@example.com', ...options.prior },
    deps: {
      kvGet: vi.fn(async () => ({
        ok: true,
        value: { schema: 1, claude_account: 'held@example.com' }
      })),
      accountCatalog: {
        listClaude: vi.fn(async () => ({ ok: true, accounts: rows })),
        resolveClaude: vi.fn(async () => ({ ok: true }))
      },
      resolveCswapPath: () => '/opt/bin/cswap',
      acquireClaudeLaunch: async () => vi.fn(),
      ...options.deps
    }
  });
  env.store.appendAttempt(WS, {
    expected_revision: env.store.snapshot(WS).revision,
    attempt: { attempt_id: 'held', bead_id: 'H1' }
  });
  env.store.holdProviderAttempt(WS, {
    attempt_id: 'held',
    patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
    runner: 'claude',
    target: {
      kind: 'usage_limit',
      model: 'opus',
      account: 'held@example.com',
      detail: 'usage_limit',
      last_error: 'usage_limit',
      resets_at: null,
      rearm_count: 0,
      attempt_ids: []
    }
  });
  env.store.setProviderLimitPolicy(WS, {
    expected_revision: env.store.snapshot(WS).revision,
    runner: 'claude',
    patch: {
      mode: 'switch',
      accounts: ['ready@example.com'],
      ...options.policy
    }
  });
  return { ...env, rows };
}

describe('external wait settlement', () => {
  test.each([true, false])(
    'uses the server record for a live exit with success=%s',
    async (success) => {
      const env = fixture();
      const resumed = /** @type {{ ok: true, attempt_id: string }} */ (
        await env.scheduler.resumeExternalWait(WS, WAIT, {
          mode: 'fork'
        })
      );
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) {
        return;
      }
      const previous = recordOf(env);
      env.externalWait.remove(WS, WAIT);
      env.externalWait.insert(
        WS,
        /** @type {any} */ ({
          ...previous,
          stage: 'detached',
          completion: null,
          resume: null,
          owner: { kind: 'worker', attempt_id: resumed.attempt_id }
        })
      );

      env.launches[0].finish({
        success,
        reason: success ? 'success' : 'no_result',
        summary: null,
        terminal_result: null,
        exit: success ? 0 : 1,
        blocked: false,
        blocked_detail: null,
        events: [],
        raw: []
      });
      await vi.waitFor(() =>
        expect(env.store.snapshot(WS).attempts[resumed.attempt_id].status).toBe(
          'waiting'
        )
      );

      expect(env.store.snapshot(WS).attempts[resumed.attempt_id]).toMatchObject(
        { cause: 'external_job', cause_detail: { wait_id: WAIT } }
      );
    }
  );

  test('proves a detached record without a result line after restart', async () => {
    const env = fixture({
      prior: { status: 'running', finished_at: null },
      record: { stage: 'detached', completion: null }
    });

    await env.scheduler.reconcile(WS);

    expect(env.store.snapshot(WS).attempts.origin).toMatchObject({
      status: 'waiting',
      cause: 'external_job',
      cause_detail: {
        wait_id: WAIT,
        jobs: [
          {
            adapter: 'process',
            pid: 1234,
            state: 'COMPLETED',
            terminal: { exit_code: 0 }
          }
        ]
      }
    });
    expect(env.launches).toHaveLength(0);
  });

  test.each(['missing', 'owner', 'stage'])(
    'fails an unproven result with %s record evidence',
    async (mismatch) => {
      const log_path = path.join(root, 'session.jsonl');
      fs.writeFileSync(log_path, '');
      const env = fixture({
        prior: { status: 'running', finished_at: null, log_path },
        sessionLog: {
          read: () => [
            {
              type: 'result',
              subtype: 'success',
              result: `대기 · external:${WAIT}`,
              is_error: false
            }
          ]
        },
        record:
          mismatch === 'owner'
            ? { owner: { kind: 'worker', attempt_id: 'different' } }
            : mismatch === 'stage'
              ? { stage: 'done' }
              : {}
      });
      if (mismatch === 'missing') {
        env.externalWait.remove(WS, WAIT);
      }

      await env.scheduler.reconcile(WS);

      expect(env.store.snapshot(WS).attempts.origin).toMatchObject({
        status: 'failed',
        cause: 'external_wait_unproven',
        cause_detail: { wait_id: WAIT }
      });
    }
  );
});

describe('external wait resume', () => {
  test('switches a held default account before the external wait resume gate', async () => {
    const env = heldAccountFixture();

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result.ok).toBe(true);
    expect(env.launches[0].settings).toMatchObject({
      claude_account: 'ready@example.com',
      resume_session_id: 'prior-session',
      fork_session: true
    });
    expect(
      env.store.snapshot(WS).attempts[env.launches[0].reservation.attempt_id]
    ).toMatchObject({
      claude_account: 'ready@example.com',
      account_sources: { claude: 'preempt_switch', codex: null },
      account_switched_from: 'held@example.com'
    });
    expect(env.bd.setMetadata).not.toHaveBeenCalledWith(
      'B1',
      'claude_account',
      expect.anything()
    );
  });

  test.each(['fork', 'fresh'])(
    'switches a held pin for a session-owned %s resume',
    async (mode) => {
      const transcript_dir = path.join(root, '.claude', 'projects', '-repo');
      fs.mkdirSync(transcript_dir, { recursive: true });
      fs.writeFileSync(path.join(transcript_dir, 'user-session.jsonl'), '{}\n');
      const env = heldAccountFixture({
        seed_prior: false,
        snapshot: {
          claude_account: 'held@example.com',
          session_ref: 'claude:user-session@host'
        },
        record: {
          owner: {
            kind: 'session',
            session_ref: 'claude:user-session@host',
            session_pid: 3333,
            session_start: AT
          }
        }
      });

      const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
        mode: /** @type {'fork'|'fresh'} */ (mode)
      });

      expect(result.ok).toBe(true);
      expect(env.launches[0].settings.claude_account).toBe('ready@example.com');
      expect(env.launches[0].settings.resume_session_id).toBe(
        mode === 'fork' ? 'user-session' : undefined
      );
      expect(
        env.store.snapshot(WS).attempts[env.launches[0].reservation.attempt_id]
      ).toMatchObject({
        claude_account: 'ready@example.com',
        account_sources: { claude: 'preempt_switch', codex: null },
        account_switched_from: 'held@example.com'
      });
      expect(env.bd.setMetadata).not.toHaveBeenCalledWith(
        'B1',
        'claude_account',
        expect.anything()
      );
    }
  );

  test('switches the account for a fresh worker continuation', async () => {
    const env = heldAccountFixture();

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result.ok).toBe(true);
    expect(env.launches[0].settings.claude_account).toBe('ready@example.com');
    expect(env.launches[0].settings).not.toHaveProperty('resume_session_id');
  });

  test('rejects a switched continuation whose account changes during preflight', async () => {
    const env = heldAccountFixture();
    env.bd.readMetadata.mockImplementation(async (_id, key) => {
      if (key === 'impl_entry') {
        env.rows[1].windows[0].pct = 100;
      }
      return env.metadata[key] ?? null;
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result).toEqual({
      ok: false,
      reason: 'continuation_settings_changed'
    });
    expect(env.launches).toHaveLength(0);
    expect(recordOf(env)?.resume?.attempt_id).toBeNull();
  });

  test.each([{ accounts: [] }, { mode: 'wait' }])(
    'keeps a repeated provider refusal unchanged under policy %j',
    async (policy) => {
      const env = heldAccountFixture({ policy });
      const first = await env.scheduler.resumeExternalWait(WS, WAIT, {
        mode: 'fork'
      });
      const before = recordOf(env);
      const update = vi.spyOn(env.externalWait, 'update');

      const second = await env.scheduler.resumeExternalWait(WS, WAIT, {
        mode: 'fork'
      });

      expect(first).toEqual({ ok: false, reason: 'provider_held' });
      expect(second).toEqual(first);
      expect(before?.resume).toMatchObject({
        attempt_id: null,
        reserved_at: null,
        error: 'provider_held'
      });
      expect(update).not.toHaveBeenCalled();
      expect(recordOf(env)).toEqual(before);
      expect(env.launches).toHaveLength(0);
    }
  );

  test('keeps a refused session wait quiet until another manual resume', async () => {
    const env = heldAccountFixture({
      seed_prior: false,
      policy: { accounts: [] },
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      }
    });
    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fresh' });
    const update = vi.spyOn(env.externalWait, 'update');

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result).toEqual({ ok: false, reason: 'provider_held' });
    expect(update).not.toHaveBeenCalled();
    env.store.setProviderLimitPolicy(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      runner: 'claude',
      patch: { accounts: ['ready@example.com'] }
    });
    await env.scheduler.reconcile(WS);
    expect(env.launches).toHaveLength(0);

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fresh' });

    expect(env.launches).toHaveLength(1);
    expect(env.launches[0].settings.claude_account).toBe('ready@example.com');
  });

  test.each(['recovery', 'candidate'])(
    'automatically retries a worker wait after account %s',
    async (change) => {
      const env = heldAccountFixture({ policy: { accounts: [] } });
      await env.scheduler.reconcile(WS);
      expect(recordOf(env)?.resume?.error).toBe('provider_held');
      if (change === 'recovery') {
        const hold = env.store.snapshot(WS).provider_hold.claude;
        env.store.providerHolds.remove(String(hold.targets[0].target_id));
        env.store.settleProviderMembers(WS, { runners: ['claude'] });
      } else {
        env.store.setProviderLimitPolicy(WS, {
          expected_revision: env.store.snapshot(WS).revision,
          runner: 'claude',
          patch: { accounts: ['ready@example.com'] }
        });
      }

      await env.scheduler.reconcile(WS);

      expect(recordOf(env)?.stage).toBe('resumed');
      expect(env.launches).toHaveLength(1);
      expect(env.launches[0].settings.claude_account).toBe(
        change === 'recovery' ? 'held@example.com' : 'ready@example.com'
      );
    }
  );

  test('forks a Codex thread with the same paired launch arguments', async () => {
    const env = fixture({
      model: 'sol',
      prior: { runner: 'codex', model: 'sol' }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result.ok).toBe(true);
    expect(env.launches[0].settings).toMatchObject({
      resume_session_id: 'prior-session',
      fork_session: true
    });
  });

  test('waits for the origin attempt to terminate', async () => {
    const env = fixture({ prior: { status: 'running', finished_at: null } });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result).toEqual({ ok: false, reason: 'origin_running' });
    expect(env.launches).toHaveLength(0);
    expect(recordOf(env)?.resume).toBeNull();
  });

  test('reserves before fork launch and settles the admission key', async () => {
    const env = fixture();

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result.ok).toBe(true);
    expect(env.launches).toHaveLength(1);
    const launch = env.launches[0];
    expect(launch.reservation).toMatchObject({
      mode: 'fork',
      launched_at: null,
      reserved_at: AT
    });
    expect(result).toEqual({
      ok: true,
      attempt_id: launch.reservation.attempt_id
    });
    expect(launch.settings).toMatchObject({
      resume_session_id: 'prior-session',
      fork_session: true
    });
    expect(launch.bead.prompt).toContain('## 외부 작업 완료');
    expect(launch.bead.prompt).toContain(
      'result.txt exists=true size=42 mtime=1000'
    );
    expect(launch.bead.prompt).toContain('관찰 완료는 구현 완료가 아니다');
    expect(recordOf(env)).toMatchObject({
      stage: 'resumed',
      resume: {
        attempt_id: launch.reservation.attempt_id,
        launched_at: AT,
        session_id: null
      }
    });
    expect(env.metadata).not.toHaveProperty('external_wait');
    expect(
      env.store.snapshot(WS).attempts[launch.reservation.attempt_id]
    ).toMatchObject({
      resumed_from: 'origin',
      continuation_mode: 'session',
      forked_from_session_id: 'prior-session'
    });
  });

  test('gate-r1 #7 persists a late fork session ID on the resumed wait', async () => {
    const env = fixture();
    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });
    expect(result.ok).toBe(true);
    expect(recordOf(env)?.stage).toBe('resumed');
    const other = env.externalWait.insert(WS, {
      .../** @type {import('./external-wait/store.js').WaitRecord} */ (
        recordOf(env)
      ),
      wait_id: 'w-abcdef012345',
      bead_id: 'B2',
      resume: {
        .../** @type {import('./external-wait/store.js').Resume} */ (
          recordOf(env)?.resume
        ),
        attempt_id: 'other',
        session_id: 'unchanged'
      }
    });

    env.launches[0].events.emit('session_id', 'fork-session');

    expect(recordOf(env)).toMatchObject({
      stage: 'resumed',
      resume: { session_id: 'fork-session' }
    });
    expect(
      env.store.snapshot(WS).attempts[env.launches[0].reservation.attempt_id]
        .session_id
    ).toBe('fork-session');
    expect(env.externalWait.get(WS, other.wait_id)?.resume?.session_id).toBe(
      'unchanged'
    );
  });

  test.each([
    [{ prior: { session_id: null } }, 'no_session_id'],
    [{ transcript_present: false }, 'transcript_missing'],
    [{ worktree_present: false }, 'worktree_missing'],
    [{ model: 'sol' }, 'runner_mismatch']
  ])(
    'records qualification failure without launching (%s)',
    async (options, reason) => {
      const env = fixture(/** @type {any} */ (options));

      const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
        mode: 'fork'
      });

      expect(result).toEqual({ ok: false, reason });
      expect(env.launches).toHaveLength(0);
      expect(recordOf(env)?.resume).toMatchObject({
        attempt_id: null,
        reserved_at: null,
        error: reason
      });
      expect(env.metadata.external_wait).toBe(WAIT);
    }
  );

  test('opens a requested fresh session without a prior transcript', async () => {
    const env = fixture({
      prior: { session_id: null },
      transcript_present: false
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result.ok).toBe(true);
    expect(env.launches[0].settings).not.toHaveProperty('resume_session_id');
    expect(env.launches[0].settings).not.toHaveProperty('fork_session');
    expect(env.launches[0].bead.prompt).toContain('## 외부 작업 완료');
  });

  test('passes the admission exception only through the proven wait entry', async () => {
    const env = fixture({
      prior: { status: 'failed', cause: 'session_failed' }
    });

    await env.scheduler.resume(WS, 'origin');
    env.store.updateAttempt(WS, {
      attempt_id: 'origin',
      patch: { status: 'waiting', cause: 'external_job' }
    });
    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });

    expect(env.admission.validate.mock.calls.map((call) => call[2])).toEqual([
      {},
      { allow_external_wait_resume: true }
    ]);
  });

  test('refuses an owner mismatch before granting the admission exception', async () => {
    const env = fixture({
      record: { owner: { kind: 'worker', attempt_id: 'other' } }
    });

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });

    expect(env.admission.validate).not.toHaveBeenCalled();
    expect(env.launches).toHaveLength(0);
  });

  test.each(['closed', 'deferred', 'in_progress'])(
    'stops a wait whose bead is %s',
    async (status) => {
      const env = fixture({ status });

      await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });

      expect(recordOf(env)).toMatchObject({
        stage: 'stopped',
        resume: { error: `bead_${status}` }
      });
      expect(env.metadata).not.toHaveProperty('external_wait');
      expect(env.launches).toHaveLength(0);
    }
  );

  test('stops a bead with an awaiting_user key even when its value is empty', async () => {
    const env = fixture({ snapshot: { awaiting_user: '' } });

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });

    expect(recordOf(env)).toMatchObject({
      stage: 'stopped',
      resume: { error: 'bead_awaiting_user' }
    });
    expect(env.launches).toHaveLength(0);
  });

  test('coalesces simultaneous completion and human resume requests', async () => {
    const env = fixture();

    const results = await Promise.all([
      env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' }),
      env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fresh' })
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(env.launches).toHaveLength(1);
  });

  test('keeps launch evidence when key removal fails', async () => {
    const env = fixture();
    env.bd.unsetMetadata.mockImplementation(async () => {});

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });

    expect(recordOf(env)).toMatchObject({
      stage: 'completing',
      resume: { launched_at: AT, error: 'external_wait_unset_failed' }
    });
    expect(env.launches).toHaveLength(1);
  });

  test('records an unqualified user session without launching', async () => {
    const env = fixture({
      seed_prior: false,
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      }
    });

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });

    expect(recordOf(env)?.resume?.error).toBe('no_session_ref');
    expect(env.launches).toHaveLength(0);
  });

  test('records controller finalization refusal before reserving a session-owned external resume', async () => {
    const notifyQueueChanged = vi.fn();
    const env = fixture({
      seed_prior: false,
      snapshot: { difficulty_input: { status: 'rated', grade: 'complex' } },
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      },
      deps: {
        notifyQueueChanged,
        execPresetCoordinator: {
          prepareController: async () => {
            throw Error('exec_settings_changed');
          }
        }
      }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result).toEqual({ ok: false, reason: 'assignment_unavailable' });
    expect(recordOf(env)?.resume).toMatchObject({
      attempt_id: null,
      reserved_at: null,
      error: 'assignment_unavailable'
    });
    expect(notifyQueueChanged).toHaveBeenCalledWith(WS);
    expect(env.launches).toHaveLength(0);
  });

  test('claims a user-owned wait before launching a fresh Worker attempt', async () => {
    const env = fixture({
      seed_prior: false,
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result.ok).toBe(true);
    expect(env.bd.setStatus).toHaveBeenCalledWith('B1', 'in_progress');
    expect(env.launches).toHaveLength(1);
    expect(recordOf(env)?.stage).toBe('resumed');
  });

  test('gate-r1 #4 acquires a missing user worktree for a fresh completion session', async () => {
    let prepared = false;
    const env = fixture({
      seed_prior: false,
      worktree_present: false,
      observation: { ok: true },
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      },
      deps: {
        fs: {
          existsSync: (/** @type {string} */ file) =>
            prepared && file === '/wt/recovered'
        }
      }
    });
    env.worktree.add.mockImplementation(async () => {
      prepared = true;
      return { path: '/wt/recovered', branch: 'B1', base_oid: 'a'.repeat(40) };
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result.ok).toBe(true);
    expect(env.worktree.removeIfDiscardable).toHaveBeenCalledWith({
      repo: WS,
      bead_id: 'B1',
      base: 'main'
    });
    expect(env.worktree.add).toHaveBeenCalledWith({
      repo: WS,
      bead_id: 'B1',
      base: 'main'
    });
    expect(env.launches[0].cwd).toBe('/wt/recovered');
    expect(env.launches[0].settings.base_oid).toBe('a'.repeat(40));
    expect(env.launches[0].settings).not.toHaveProperty('resume_session_id');
    expect(env.launches[0].bead.prompt).toContain('## 외부 작업 완료');
  });

  test('backs up residue while preserving the external completion reservation', async () => {
    let prepared = false;
    const backupFreshResidue = vi.fn(async () => ({
      ok: true,
      backup_path: '/backups/one'
    }));
    const append = vi.fn();
    const env = fixture({
      seed_prior: false,
      worktree_present: false,
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      },
      observation: {
        identity: {
          branch: 'B1',
          worktree_realpath: null,
          head_sha: null,
          branch_head_sha: 'b'.repeat(40),
          base_oid: 'a'.repeat(40),
          status_digest: 'status'
        }
      },
      deps: {
        backupFreshResidue,
        timeline: { append },
        gitRun: async (/** @type {string[]} */ args) => ({
          code: 0,
          stdout: args[0] === 'ls-remote' ? '' : 'B1\n',
          stderr: ''
        }),
        fs: { existsSync: () => prepared }
      }
    });
    env.worktree.add.mockImplementation(async () => {
      prepared = true;
      return { path: '/wt/recovered', branch: 'B1', base_oid: 'a'.repeat(40) };
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result.ok).toBe(true);
    expect(backupFreshResidue).toHaveBeenCalledOnce();
    expect(env.launches[0].bead.prompt).toContain('## 외부 작업 완료');
    expect(env.launches[0].reservation.attempt_id).toBe(
      recordOf(env)?.resume?.attempt_id
    );
    expect(env.launches[0].cwd).toBe('/wt/recovered');
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'stale_work_auto',
        detail: '/backups/one'
      })
    );
    expect(env.store.snapshot(WS).admission.B1).toBeUndefined();
  });

  // UI-68r5 §3.1: the unreadable remote (`remote_ref_observe_failed`) is an
  // environment reason, so the failure waits on the env retry ladder — and it
  // records this resume, which its rung replays.
  test('preserves stale work when fresh user worktree acquisition remains unresolved', async () => {
    const env = fixture({
      seed_prior: false,
      worktree_present: false,
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result).toEqual({ ok: false, reason: 'stale_work_unresolved' });
    expect(env.worktree.add).not.toHaveBeenCalled();
    expect(env.launches).toHaveLength(0);
    expect(env.metadata.external_wait).toBe(WAIT);
    expect(Object.values(env.store.snapshot(WS).attempts).at(-1)).toMatchObject(
      {
        status: 'retry_wait',
        cause: 'stale_work_unresolved',
        dismissed_at: null,
        cause_detail: {
          summary: 'remote_ref_observe_failed',
          external_wait: { wait_id: WAIT, mode: 'fresh' }
        }
      }
    );
  });

  test('forks the local session_ref into a new Worker attempt', async () => {
    const transcript_dir = path.join(root, '.claude', 'projects', '-repo');
    fs.mkdirSync(transcript_dir, { recursive: true });
    fs.writeFileSync(path.join(transcript_dir, 'user-session.jsonl'), '{}\n');
    const env = fixture({
      seed_prior: false,
      snapshot: { session_ref: 'claude:user-session@host' },
      record: {
        owner: {
          kind: 'session',
          session_ref: 'claude:user-session@host',
          session_pid: 3333,
          session_start: AT
        }
      }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result.ok).toBe(true);
    expect(env.launches[0].settings).toMatchObject({
      resume_session_id: 'user-session',
      fork_session: true
    });
    expect(env.launches[0].cwd).toBe('/wt/B1');
    expect(Object.values(env.store.snapshot(WS).attempts)).toHaveLength(1);
    expect(env.bd.setStatus).toHaveBeenCalledWith('B1', 'in_progress');
  });

  test('preserves a waiting external-job worktree during fresh dispatch preflight', async () => {
    const env = fixture({
      deps: {
        gitRun: async (/** @type {string[]} */ args) => ({
          code: 0,
          stdout: args[0] === 'ls-remote' ? '' : 'B1\n',
          stderr: ''
        })
      }
    });
    delete env.metadata.external_wait;
    env.store.place(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      bead_id: 'B1'
    });
    env.store.setAutoAdvance(WS, true);

    await env.scheduler.tick(WS);

    expect(env.worktree.removeIfDiscardable).toHaveBeenCalledWith(
      expect.objectContaining({ bead_id: 'B1', preserve: true })
    );
    expect(env.worktree.add).not.toHaveBeenCalled();
    expect(env.worktree.removeIfDiscardable).toHaveBeenCalledTimes(1);
    expect(env.store.snapshot(WS).admission.B1).toBeUndefined();
    expect(Object.values(env.store.snapshot(WS).attempts).at(-1)).toMatchObject(
      { status: 'running' }
    );
    expect(env.launches).toHaveLength(1);
  });
});

describe('external wait reservation recovery', () => {
  test.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false]
  ])('settles launched=%s and recorded=%s', async (launched, recorded) => {
    const env = fixture({
      record: {
        resume: {
          mode: 'fork',
          attempt_id: 'reserved',
          reserved_at: AT,
          launched_at: launched ? AT : null,
          session_id: null,
          error: null
        }
      }
    });
    if (recorded) {
      env.store.appendAttempt(WS, {
        expected_revision: env.store.snapshot(WS).revision,
        attempt: {
          attempt_id: 'reserved',
          bead_id: 'B1',
          status: 'done',
          finished_at: 2
        }
      });
    }

    await env.scheduler.reconcile(WS);

    expect(recordOf(env)?.stage).toBe('resumed');
    expect(env.metadata).not.toHaveProperty('external_wait');
    expect(env.launches).toHaveLength(!launched && !recorded ? 1 : 0);
  });

  test('gate-r1 #1 resumes an unreserved worker completion after restart', async () => {
    const env = fixture();

    await env.scheduler.reconcile(WS);

    expect(recordOf(env)?.stage).toBe('resumed');
    expect(env.launches).toHaveLength(1);
  });

  test('gate-r1 #1 reconnects completion hooks while the origin is still running', async () => {
    const onCompletion = vi.fn();
    const env = fixture({
      prior: { status: 'running', pid: 3333, finished_at: null },
      deps: { probePid: () => ({ alive: true, started_at: 1 }) },
      onCompletion
    });

    await env.scheduler.reconcile(WS);

    expect(onCompletion).toHaveBeenCalledExactlyOnceWith(
      WS,
      expect.objectContaining({ wait_id: WAIT, resume: null })
    );
    expect(env.launches).toHaveLength(0);
  });

  test('gate-r1 #1 leaves unreserved session completion for manual resume without notifying again', async () => {
    const onCompletion = vi.fn();
    const env = fixture({
      onCompletion,
      seed_prior: false,
      record: {
        owner: {
          kind: 'session',
          session_ref: 'missing',
          session_pid: 3333,
          session_start: AT
        }
      }
    });

    await env.scheduler.reconcile(WS);

    expect(recordOf(env)?.stage).toBe('completing');
    expect(recordOf(env)?.resume).toBeNull();
    expect(env.launches).toHaveLength(0);
    expect(onCompletion).not.toHaveBeenCalled();
  });

  test.each(['reconcile', 'settleExternalWaitReservations'])(
    'gate-r1 #2 retries a %s prerecord without treating it as launch evidence',
    async (method) => {
      const env = fixture({
        record: {
          resume: {
            mode: 'fork',
            attempt_id: 'reserved',
            reserved_at: AT,
            launched_at: null,
            session_id: null,
            error: null
          }
        }
      });
      env.store.appendAttempt(WS, {
        expected_revision: env.store.snapshot(WS).revision,
        attempt: {
          attempt_id: 'reserved',
          bead_id: 'B1',
          repo: WS,
          target_base: 'main',
          runner: 'claude',
          status: 'running',
          started_at: null,
          pid: null
        }
      });

      await env.scheduler[
        /** @type {'reconcile'|'settleExternalWaitReservations'} */ (method)
      ](WS);

      expect(env.store.snapshot(WS).attempts.reserved.status).not.toBe(
        'running'
      );
      expect(env.launches).toHaveLength(1);
      expect(recordOf(env)).toMatchObject({
        stage: 'resumed',
        resume: { attempt_id: env.launches[0].reservation.attempt_id }
      });
      expect(env.launches[0].reservation.attempt_id).not.toBe('reserved');
    }
  );

  test.each([
    { started_at: 1, pid: null },
    { started_at: null, pid: 3333 }
  ])(
    'gate-r1 #2 settles actual run evidence %j without launching twice',
    async (evidence) => {
      const env = fixture({
        record: {
          resume: {
            mode: 'fork',
            attempt_id: 'reserved',
            reserved_at: AT,
            launched_at: null,
            session_id: null,
            error: null
          }
        }
      });
      env.store.appendAttempt(WS, {
        expected_revision: env.store.snapshot(WS).revision,
        attempt: {
          attempt_id: 'reserved',
          bead_id: 'B1',
          status: 'running',
          ...evidence
        }
      });

      await env.scheduler.settleExternalWaitReservations(WS);

      expect(recordOf(env)?.stage).toBe('resumed');
      expect(env.launches).toHaveLength(0);
    }
  );
});

/**
 * A session-owned completing wait whose Bead session_ref names a local, dead
 * claude session, with a fake tmux launcher.
 *
 * @param {{ record?: Record<string, any>, snapshot?: Record<string, any>, launch?: any, panes?: any, deps?: Record<string, any> }} [options]
 */
function sessionFixture(options = {}) {
  const transcript_dir = path.join(root, '.claude', 'projects', '-repo');
  fs.mkdirSync(transcript_dir, { recursive: true });
  fs.writeFileSync(path.join(transcript_dir, 'user-session.jsonl'), '{}\n');
  fs.mkdirSync(path.join(root, '.claude', 'sessions'), { recursive: true });
  const worktree_dir = path.join(root, 'wt');
  fs.mkdirSync(worktree_dir, { recursive: true });
  const launcher = {
    focusSession: vi.fn(async () => ({
      ok: true,
      tmux_session: 'dev',
      tmux_window: null
    })),
    locateSession: vi.fn(async () => ({
      ok: true,
      found: true,
      tmux_session: 'dev',
      tmux_window: '@1',
      pane_id: '%7',
      mux: 'tmux'
    })),
    launch: vi.fn(
      async () =>
        options.launch || {
          session: 'launched',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'B1',
          pane_id: '%7'
        }
    ),
    paneAlive: vi.fn(async () => 'dead'),
    listPanesExtended: vi.fn(
      async () => options.panes || { ok: true, rows: [] }
    ),
    bridgeActive: vi.fn(() => false)
  };
  const env = fixture({
    seed_prior: false,
    snapshot: { session_ref: 'claude:user-session@host', ...options.snapshot },
    record: {
      worktree: worktree_dir,
      owner: {
        kind: 'session',
        session_ref: 'claude:user-session@host',
        session_pid: 3333,
        session_start: AT
      },
      ...options.record
    },
    deps: {
      interactiveLauncher: launcher,
      externalWaitSessionResume: { run: vi.fn() },
      ...options.deps
    }
  });
  return { ...env, launcher, worktree_dir };
}

describe('external wait session resume', () => {
  test.each([
    [2, 'focus'],
    [3, 'recheck']
  ])(
    'discards %s snapshot results when the wait stops during %s verification',
    async (snapshot_number, action) => {
      const run = vi.fn(async (/** @type {string[]} */ argv) => ({
        code: 0,
        stderr: '',
        stdout:
          argv[0] === 'env'
            ? 'start'
            : argv[0] === 'tmux'
              ? 'dev:@1.%7 123 0'
              : ''
      }));
      const env = sessionFixture({
        deps: { externalWaitSessionResume: { run } }
      });
      fs.writeFileSync(
        path.join(root, '.claude', 'sessions', 'owner.json'),
        JSON.stringify({
          sessionId: 'user-session',
          pid: 123,
          procStart: 'start',
          tmux: 'dev:@1.%7'
        })
      );
      env.store.recordExternalWaitFeedback(WS, WAIT, {
        bead_id: 'B1',
        kind: 'session_resume',
        reason: 'owner_alive',
        at: 1,
        session_ref: 'claude:user-session@host',
        owner_tmux: 'dev:@1.%7'
      });
      const feedback = env.store.snapshot(WS).external_wait_feedback[WAIT];
      const save = vi.spyOn(env.store, 'recordExternalWaitFeedback');
      const snap = await env.bd.snapshotBead();
      let snapshots = 0;
      env.bd.snapshotBead.mockImplementation(async () => {
        await Promise.resolve();
        snapshots += 1;
        if (snapshots === snapshot_number) {
          env.externalWait.update(WS, WAIT, (record) => {
            record.stage = 'stopped';
          });
        }
        return snap;
      });

      const result = await env.scheduler.inspectExternalWaitOwner(WS, WAIT, {
        bead_id: 'B1',
        version: feedback.version,
        action: /** @type {'focus'|'recheck'} */ (action)
      });

      expect(result).toEqual({ ok: false, reason: 'feedback_changed' });
      expect(env.launcher.focusSession).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(env.store.snapshot(WS).external_wait_feedback[WAIT]).toEqual(
        feedback
      );
      expect(env.metadata.external_wait).toBe(WAIT);
    }
  );

  test('skips execution for a service refusal even after the reservation clears', async () => {
    const env = sessionFixture();
    const before = JSON.stringify(recordOf(env));

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'session',
      refused: 'resume_reserved'
    });

    expect(result).toEqual({ ok: false, reason: 'resume_reserved' });
    expect(env.launcher.launch).not.toHaveBeenCalled();
    expect(env.launches).toEqual([]);
    expect(JSON.stringify(recordOf(env))).toBe(before);
  });

  test('records a service reservation refusal without executing a resume', async () => {
    const env = sessionFixture({
      record: {
        resume: {
          mode: 'session',
          attempt_id: null,
          reserved_at: AT,
          launched_at: null,
          session_id: 'user-session',
          error: null
        }
      }
    });
    const service = createExternalWaitService({
      store: env.externalWait,
      observer: { observeRecord: vi.fn(), withOperationLock: vi.fn() },
      bd: { setExternalWait: vi.fn(), unsetExternalWait: vi.fn() },
      resume: (workspace, wait_id, mode, refusal) =>
        env.scheduler.resumeExternalWait(workspace, wait_id, {
          mode,
          ...refusal
        })
    });
    const before = JSON.stringify(recordOf(env));
    env.admission.validate.mockClear();

    const result = await service.resume(WS, WAIT, 'session');

    expect(result).toEqual({
      ok: false,
      status: 409,
      error: 'resume_reserved'
    });
    expect(env.store.snapshot(WS).external_wait_feedback[WAIT]).toMatchObject({
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'resume_reserved'
    });
    expect(env.admission.validate).not.toHaveBeenCalled();
    expect(env.launcher.launch).not.toHaveBeenCalled();
    expect(env.launches).toEqual([]);
    expect(JSON.stringify(recordOf(env))).toBe(before);
  });

  test('focuses only a verified current original pane without releasing the wait', async () => {
    const run = vi.fn(async (/** @type {string[]} */ argv) => ({
      code: 0,
      stderr: '',
      stdout:
        argv[0] === 'env'
          ? 'start'
          : argv[0] === 'tmux'
            ? 'dev:@1.%7 100 0'
            : '100'
    }));
    const env = sessionFixture({
      deps: { externalWaitSessionResume: { run } }
    });
    fs.writeFileSync(
      path.join(root, '.claude', 'sessions', 'owner.json'),
      JSON.stringify({
        sessionId: 'user-session',
        pid: 123,
        procStart: 'start',
        tmux: 'dev:@1.%7'
      })
    );
    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'session' });
    const version = env.store.snapshot(WS).external_wait_feedback[WAIT].version;

    const result = await env.scheduler.inspectExternalWaitOwner(WS, WAIT, {
      bead_id: 'B1',
      version,
      action: 'focus'
    });

    expect(result.ok).toBe(true);
    expect(env.launcher.focusSession).toHaveBeenCalledExactlyOnceWith(
      'user-session'
    );
    expect(env.launcher.launch).not.toHaveBeenCalled();
    expect(recordOf(env)?.stage).toBe('completing');
    expect(env.store.snapshot(WS).external_wait_feedback[WAIT].reason).toBe(
      'owner_alive'
    );
  });

  test('keeps tmux focus failures on the same card', async () => {
    const run = vi.fn(async (/** @type {string[]} */ argv) => ({
      code: 0,
      stderr: '',
      stdout:
        argv[0] === 'env'
          ? 'start'
          : argv[0] === 'tmux'
            ? 'dev:@1.%7 123 0'
            : ''
    }));
    const env = sessionFixture({
      deps: { externalWaitSessionResume: { run } }
    });
    fs.writeFileSync(
      path.join(root, '.claude', 'sessions', 'owner.json'),
      JSON.stringify({
        sessionId: 'user-session',
        pid: 123,
        procStart: 'start',
        tmux: 'dev:@1.%7'
      })
    );
    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'session' });
    env.launcher.focusSession.mockResolvedValue(
      /** @type {any} */ ({ ok: false, error: 'select_failed' })
    );
    const version = env.store.snapshot(WS).external_wait_feedback[WAIT].version;

    await env.scheduler.inspectExternalWaitOwner(WS, WAIT, {
      bead_id: 'B1',
      version,
      action: 'focus'
    });

    expect(
      env.store.snapshot(WS).external_wait_feedback[WAIT].focus_error
    ).toBe('select_failed');
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('discards a delayed recheck after the wait ends', async () => {
    const env = sessionFixture();
    env.store.recordExternalWaitFeedback(WS, WAIT, {
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'owner_alive',
      at: 1,
      session_ref: 'claude:user-session@host',
      owner_tmux: 'dev:@1.%7'
    });
    const version = env.store.snapshot(WS).external_wait_feedback[WAIT].version;
    /** @type {(value: any) => void} */
    let finish = () => {};
    env.bd.snapshotBead.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const pending = env.scheduler.inspectExternalWaitOwner(WS, WAIT, {
      bead_id: 'B1',
      version,
      action: 'recheck'
    });
    env.externalWait.update(WS, WAIT, (record) => {
      record.stage = 'stopped';
    });
    env.store.recordExternalWaitFeedback(WS, WAIT, null);

    finish({ session_ref: 'claude:user-session@host' });
    const result = await pending;

    expect(result.reason).toBe('feedback_changed');
    expect(env.store.snapshot(WS).external_wait_feedback).toEqual({});
  });
  test('persists an unverified owner refusal without changing the wait bytes', async () => {
    const env = sessionFixture({
      deps: {
        externalWaitSessionResume: {
          sessionsDir: path.join(root, 'missing-registry')
        }
      }
    });
    const before = JSON.stringify(recordOf(env));

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'session' });

    expect(JSON.stringify(recordOf(env))).toBe(before);
    expect(
      createQueueStore().load(WS).external_wait_feedback[WAIT]
    ).toMatchObject({
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'owner_unverified',
      session_ref: 'claude:user-session@host',
      owner_tmux: null
    });
    expect(env.launcher.launch).not.toHaveBeenCalled();
    expect(env.metadata.external_wait).toBe(WAIT);
  });

  test('reports a feedback persistence failure without retrying execution', async () => {
    const env = sessionFixture({
      deps: {
        externalWaitSessionResume: {
          sessionsDir: path.join(root, 'missing-registry')
        }
      }
    });
    vi.spyOn(env.store, 'recordExternalWaitFeedback').mockImplementation(() => {
      throw new Error('disk_full');
    });

    const result = env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'session'
    });

    await expect(result).rejects.toThrow('disk_full');
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('rechecks an ended owner without launching a session', async () => {
    const env = sessionFixture();
    env.store.recordExternalWaitFeedback(WS, WAIT, {
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'owner_alive',
      at: 1,
      session_ref: 'claude:user-session@host',
      owner_tmux: 'dev:@1.%7'
    });
    const feedback = env.store.snapshot(WS).external_wait_feedback[WAIT];

    await env.scheduler.inspectExternalWaitOwner(WS, WAIT, {
      bead_id: 'B1',
      version: feedback.version,
      action: 'recheck'
    });

    expect(env.store.snapshot(WS).external_wait_feedback[WAIT].reason).toBe(
      'owner_dead'
    );
    expect(env.launcher.launch).not.toHaveBeenCalled();
    expect(recordOf(env)?.stage).toBe('completing');
    expect(env.metadata.external_wait).toBe(WAIT);
  });

  test('rejects a stale owner recheck after another refusal', async () => {
    const env = sessionFixture();
    const feedback = {
      bead_id: 'B1',
      kind: /** @type {const} */ ('session_resume'),
      reason: 'owner_alive',
      at: 1,
      session_ref: 'claude:user-session@host',
      owner_tmux: 'dev:@1.%7'
    };
    env.store.recordExternalWaitFeedback(WS, WAIT, feedback);
    const old_version =
      env.store.snapshot(WS).external_wait_feedback[WAIT].version;
    env.store.recordExternalWaitFeedback(WS, WAIT, {
      ...feedback,
      reason: 'owner_unverified'
    });

    const result = await env.scheduler.inspectExternalWaitOwner(WS, WAIT, {
      bead_id: 'B1',
      version: old_version,
      action: 'recheck'
    });

    expect(result).toEqual({ ok: false, reason: 'feedback_changed' });
    expect(env.store.snapshot(WS).external_wait_feedback[WAIT].reason).toBe(
      'owner_unverified'
    );
  });

  test('keeps feedback when original window movement cannot verify a pane', async () => {
    const env = sessionFixture();
    env.store.recordExternalWaitFeedback(WS, WAIT, {
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'owner_alive',
      at: 1,
      session_ref: 'claude:user-session@host',
      owner_tmux: 'dev:@1.%7'
    });
    const version = env.store.snapshot(WS).external_wait_feedback[WAIT].version;

    const result = await env.scheduler.inspectExternalWaitOwner(WS, WAIT, {
      bead_id: 'B1',
      version,
      action: 'focus'
    });

    expect(result.ok).toBe(false);
    expect(
      env.store.snapshot(WS).external_wait_feedback[WAIT].focus_error
    ).toBe('owner_location_unverified');
    expect(env.launcher.launch).not.toHaveBeenCalled();
    expect(recordOf(env)?.stage).toBe('completing');
  });

  test('removes feedback only after the launch and key settlement succeed', async () => {
    const env = sessionFixture();
    env.store.recordExternalWaitFeedback(WS, WAIT, {
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'owner_dead',
      at: 1,
      session_ref: 'claude:user-session@host',
      owner_tmux: null
    });

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'session' });

    expect(recordOf(env)?.stage).toBe('resumed');
    expect(env.store.snapshot(WS).external_wait_feedback).toEqual({});
  });
  test('launches the preserved session without an attempt or admission', async () => {
    const env = sessionFixture();

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'session'
    });

    expect(result).toMatchObject({
      ok: true,
      mode: 'session',
      session: 'launched',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'B1',
      pane_id: '%7'
    });
    expect(env.admission.validate).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).attempts).toEqual({});
    expect(env.launches).toHaveLength(0);
    expect(recordOf(env)?.stage).toBe('resumed');
    expect(env.metadata).not.toHaveProperty('external_wait');
  });

  test('refuses a worker-owned wait in session mode', async () => {
    const env = sessionFixture({
      record: { owner: { kind: 'worker', attempt_id: 'origin' } }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'session'
    });

    expect(result).toEqual({ ok: false, reason: 'resume_not_allowed' });
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('refuses a claimed bead as bead_running', async () => {
    const env = sessionFixture();
    env.store.appendAttempt(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      attempt: { attempt_id: 'live', bead_id: 'B1', status: 'running' }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'session'
    });

    expect(result).toEqual({ ok: false, reason: 'bead_running' });
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('refuses while a discard is in progress', async () => {
    const env = sessionFixture();
    env.store.createDiscardOperation(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      operation: { operation_id: 'op-1', bead_id: 'B1', source_snapshot: {} }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'session'
    });

    expect(result).toEqual({ ok: false, reason: 'discard_in_progress' });
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('stops the wait when the bead is no longer open', async () => {
    const env = sessionFixture({ snapshot: { status: 'closed' } });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'session'
    });

    expect(result).toEqual({ ok: false, reason: 'bead_closed' });
    expect(recordOf(env)?.stage).toBe('stopped');
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('refuses fresh while a session reservation is in progress', async () => {
    const env = sessionFixture({
      record: {
        resume: {
          mode: 'session',
          attempt_id: null,
          reserved_at: AT,
          launched_at: null,
          session_id: 'user-session',
          error: null
        }
      }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result).toEqual({ ok: false, reason: 'resume_reserved' });
    expect(env.launches).toHaveLength(0);
  });
});

describe('external wait session reservation recovery', () => {
  test('keeps a failed session record untouched', async () => {
    const failed = {
      mode: 'session',
      attempt_id: null,
      reserved_at: AT,
      launched_at: null,
      session_id: 'user-session',
      error: 'tmux_unavailable'
    };
    const env = sessionFixture({ record: { resume: failed } });

    await env.scheduler.settleExternalWaitReservations(WS);

    expect(recordOf(env)).toMatchObject({
      stage: 'completing',
      resume: failed
    });
    expect(env.metadata).toHaveProperty('external_wait', WAIT);
  });

  test('releases the key of a launched session reservation', async () => {
    const env = sessionFixture({
      record: {
        resume: {
          mode: 'session',
          attempt_id: null,
          reserved_at: AT,
          launched_at: AT,
          session_id: 'user-session',
          error: null
        }
      }
    });

    await env.scheduler.settleExternalWaitReservations(WS);

    expect(recordOf(env)?.stage).toBe('resumed');
    expect(env.metadata).not.toHaveProperty('external_wait');
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('settles an unfinished reservation from a live resume pane', async () => {
    const env = sessionFixture({
      record: {
        resume: {
          mode: 'session',
          attempt_id: null,
          reserved_at: AT,
          launched_at: null,
          session_id: 'user-session',
          error: null
        }
      },
      panes: {
        ok: true,
        rows: [
          {
            session: 'bdui-inquiry',
            window: 'B1',
            pane: '%9',
            dead: '0',
            cwd: '/wt',
            agent_runtime: 'claude',
            key: 'B1'
          }
        ]
      }
    });

    await env.scheduler.settleExternalWaitReservations(WS);

    expect(recordOf(env)).toMatchObject({
      stage: 'resumed',
      resume: { launched_at: AT }
    });
    expect(
      env.store.snapshot(WS).interactive_sessions['B1:external_resume']
    ).toMatchObject({
      kind: 'external_resume',
      mode: 'resume',
      source: 'recovered',
      session_id: 'user-session',
      session_id_source: 'launch',
      pane_id: '%9'
    });
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('drops an unfinished reservation without a pane and never relaunches', async () => {
    const env = sessionFixture({
      record: {
        resume: {
          mode: 'session',
          attempt_id: null,
          reserved_at: AT,
          launched_at: null,
          session_id: 'user-session',
          error: null
        }
      }
    });

    await env.scheduler.settleExternalWaitReservations(WS);

    expect(recordOf(env)).toMatchObject({ stage: 'completing', resume: null });
    expect(env.metadata).toHaveProperty('external_wait', WAIT);
    expect(env.launcher.launch).not.toHaveBeenCalled();
  });

  test('writes nothing when the tmux observation fails', async () => {
    const reservation = {
      mode: 'session',
      attempt_id: null,
      reserved_at: AT,
      launched_at: null,
      session_id: 'user-session',
      error: null
    };
    const env = sessionFixture({
      record: { resume: reservation },
      panes: { ok: false, error: 'no server' }
    });

    await env.scheduler.settleExternalWaitReservations(WS);

    expect(recordOf(env)).toMatchObject({
      stage: 'completing',
      resume: reservation
    });
    expect(env.metadata).toHaveProperty('external_wait', WAIT);
  });
});

describe('외부 작업 완료 conversation (UI-18a5 §3.4)', () => {
  const KEY = 'B1:external_resume';

  /**
   * A session resume that already opened its conversation: the record sits at
   * `resumed` with the key unset, and one live `external_resume` pane.
   *
   * @param {Record<string, any>} [options]
   */
  function conversationFixture(options = {}) {
    const transcript_dir = path.join(root, '.claude', 'projects', '-repo');
    fs.mkdirSync(transcript_dir, { recursive: true });
    fs.writeFileSync(path.join(transcript_dir, 'user-session.jsonl'), '{}\n');
    const pane = {
      key: 'B1',
      pane: '%8',
      dead: '0',
      session: 'dev',
      window: 'B1',
      cwd: WS,
      agent_runtime: 'claude',
      agent_running: '',
      agent_attention: ''
    };
    const panes = { rows: [pane] };
    const launcher = {
      launch: vi.fn(),
      paneAlive: vi.fn(async () => 'dead'),
      listPanesExtended: vi.fn(async (/** @type {string} */ marker) => ({
        ok: true,
        rows: marker === EXTERNAL_RESUME_PANE_MARKER ? panes.rows : []
      })),
      capturePaneTail: vi.fn(async () => ({ ok: true, line: '❯ ' })),
      sendExit: vi.fn(async () => ({ ok: true })),
      killWindow: vi.fn(async () => ({ ok: true })),
      bridgeActive: vi.fn(() => false)
    };
    /** @type {{ current: any }} */
    const message = { current: null };
    const transcript = {
      location: { locality: 'local', file: '/t', last_event_at: 450 }
    };
    const notify = {
      attemptStarted: vi.fn(),
      attemptFailed: vi.fn(),
      prWaitEntered: vi.fn(),
      conversationTakeover: vi.fn()
    };
    const env = fixture({
      seed_prior: false,
      status: options.status,
      snapshot: {
        session_ref: 'claude:user-session@host',
        ...options.snapshot
      },
      record: {
        owner: {
          kind: 'session',
          session_ref: 'claude:user-session@host',
          session_pid: 3333,
          session_start: AT
        },
        stage: 'resumed',
        resume: {
          mode: 'session',
          attempt_id: null,
          reserved_at: AT,
          launched_at: AT,
          session_id: 'user-session',
          error: null
        },
        ...options.record
      },
      deps: {
        interactiveLauncher: launcher,
        readLastAssistantMessage: () => message.current,
        resolveSessionFile: () => transcript.location,
        notify,
        timeline: { append: vi.fn() },
        ...options.deps
      }
    });
    delete env.metadata.external_wait;
    env.store.recordInteractiveSession(WS, {
      bead_id: 'B1',
      kind: 'external_resume',
      provider: 'claude',
      pane_id: '%8',
      tmux_session: 'dev',
      tmux_window: 'B1',
      cwd: WS,
      launched_at: 500,
      last_seen_alive_at: 500,
      state: 'live',
      mode: 'resume',
      source: 'session_ref',
      session_id: 'user-session',
      session_id_source: 'launch',
      conversation: {
        stop: `외부 작업 완료 ${WAIT}`,
        wait_id: WAIT,
        ...options.conversation
      }
    });
    return { ...env, launcher, panes, message, transcript, notify };
  }

  /** @param {ReturnType<typeof conversationFixture>} env */
  const conversationOf = (env) =>
    env.store.snapshot(WS).interactive_sessions[KEY];

  /**
   * @param {ReturnType<typeof conversationFixture>} env
   * @param {string} text
   * @param {number} [at]
   */
  function say(env, text, at = 900) {
    env.message.current = { text, at, first_line: text, excerpt: text };
    env.transcript.location = {
      ...env.transcript.location,
      last_event_at: at + 50
    };
  }

  /** A handoff reservation as the result-line pass writes it. */
  const HANDOFF = {
    processed_message_at: 900,
    result: { kind: 'handoff', line: '인계 · 결과 확인 뒤 커밋', at: 950 },
    handoff: {
      line: '인계 · 결과 확인 뒤 커밋',
      source: 'result_line',
      message_at: 900,
      reserved_at: 950
    }
  };

  test('records each new non-result message without a push', async () => {
    const env = conversationFixture();
    say(env, '결과 파일을 다시 볼까요?');
    await env.scheduler.reconcileInteractiveSessions(WS);
    await env.scheduler.reconcileInteractiveSessions(WS);

    say(env, '그럼 재실행할까요?', 960);
    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(conversationOf(env).conversation).toMatchObject({
      processed_message_at: 960,
      message_excerpt: '그럼 재실행할까요?'
    });
    expect(env.notify.conversationTakeover).not.toHaveBeenCalled();
  });

  test('returns a held conversation to its completion row', async () => {
    const env = conversationFixture();
    say(env, '보류 · 내일 본다');
    await env.scheduler.reconcileInteractiveSessions(WS);
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.metadata.external_wait).toBe(WAIT);
    expect(recordOf(env)).toMatchObject({ stage: 'completing', resume: null });
    expect(conversationOf(env)).toBeUndefined();
  });

  test('returns a conversation whose window vanished without a result line', async () => {
    const env = conversationFixture();
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.bd.setMetadata).toHaveBeenCalledWith(
      'B1',
      'external_wait',
      WAIT
    );
    expect(recordOf(env)).toMatchObject({ stage: 'completing', resume: null });
    expect(conversationOf(env)).toBeUndefined();
  });

  test('re-runs the revert after a stop between the key write and the record move', async () => {
    const env = conversationFixture();
    vi.spyOn(env.externalWait, 'revertSessionResume').mockImplementationOnce(
      () => {
        throw new Error('disk full');
      }
    );
    env.panes.rows = [];
    await env.scheduler.reconcileInteractiveSessions(WS);
    const midway = {
      key: env.metadata.external_wait,
      stage: recordOf(env)?.stage,
      kept: conversationOf(env) !== undefined
    };

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(midway).toEqual({ key: WAIT, stage: 'resumed', kept: true });
    expect(recordOf(env)).toMatchObject({ stage: 'completing', resume: null });
    expect(conversationOf(env)).toBeUndefined();
  });

  test('leaves a taken-over Bead to the session without re-setting the key', async () => {
    const env = conversationFixture({ status: 'in_progress' });
    say(env, '인수 · 이 세션에서 끝까지 간다');
    await env.scheduler.reconcileInteractiveSessions(WS);
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.notify.conversationTakeover).toHaveBeenCalledExactlyOnceWith({
      bead_id: 'B1'
    });
    expect(env.metadata).not.toHaveProperty('external_wait');
    expect(recordOf(env)?.stage).toBe('resumed');
  });

  describe('handback after a takeover (UI-3713)', () => {
    /**
     * A live 외부 작업 완료 conversation that ended its turn in a takeover,
     * with the Bead at `status`.
     *
     * @param {string} status
     */
    async function takenOver(status) {
      const env = conversationFixture({ status });
      say(env, '이 대화에서 마무리 · 이 세션에서 끝까지 간다');
      await env.scheduler.reconcileInteractiveSessions(WS);
      return env;
    }

    test('dispatches one Worker attempt from a later 워커가 이어감 line while the Bead is open', async () => {
      const env = await takenOver('open');
      say(env, '워커가 이어감 · 결과 확인 뒤 커밋', 960);
      await env.scheduler.reconcileInteractiveSessions(WS);
      const reserved = conversationOf(env)?.conversation?.handoff;
      env.panes.rows = [];

      await env.scheduler.reconcileInteractiveSessions(WS);

      expect(reserved).toMatchObject({ source: 'result_line', target: null });
      expect(env.launches).toHaveLength(1);
      expect(env.launches[0].settings).toMatchObject({
        resume_session_id: 'user-session',
        fork_session: true
      });
    });

    test('only marks a later handoff line processed while the Bead is in_progress', async () => {
      const env = await takenOver('in_progress');
      say(env, '워커가 이어감 · 결과 확인 뒤 커밋', 960);

      await env.scheduler.reconcileInteractiveSessions(WS);

      expect(conversationOf(env)?.conversation).toMatchObject({
        processed_message_at: 960,
        result: { kind: 'takeover' },
        handoff: null
      });
      expect(env.launcher.sendExit).not.toHaveBeenCalled();
    });

    test('dispatches one Worker attempt from the button on a live takeover', async () => {
      const env = await takenOver('open');
      const result = await env.scheduler.conversationHandoff(WS, {
        bead_id: 'B1',
        attempt_id: null
      });
      env.panes.rows = [];

      await env.scheduler.reconcileInteractiveSessions(WS);

      expect(result).toEqual({ ok: true, reason: null, pending: true });
      expect(env.launches).toHaveLength(1);
      expect(conversationOf(env)).toBeUndefined();
    });

    test('refuses the button on a live takeover as not_open while the Bead is in_progress', async () => {
      const env = await takenOver('in_progress');

      const result = await env.scheduler.conversationHandoff(WS, {
        bead_id: 'B1',
        attempt_id: null
      });

      expect(result).toEqual({ ok: false, reason: 'not_open' });
      expect(env.launcher.sendExit).not.toHaveBeenCalled();
    });

    test('returns a closed takeover to its completion row while the Bead is open', async () => {
      const env = await takenOver('open');
      env.panes.rows = [];

      await env.scheduler.reconcileInteractiveSessions(WS);

      expect(env.metadata.external_wait).toBe(WAIT);
      expect(recordOf(env)).toMatchObject({
        stage: 'completing',
        resume: null
      });
      expect(conversationOf(env)).toBeUndefined();
    });
  });

  test('dispatches one Worker attempt from the conversation session on handoff', async () => {
    const env = conversationFixture({ conversation: HANDOFF });
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.launches).toHaveLength(1);
    expect(env.launches[0].settings).toMatchObject({
      resume_session_id: 'user-session',
      fork_session: true
    });
    const attempt = Object.values(env.store.snapshot(WS).attempts).at(-1);
    expect(attempt?.conversation_source).toEqual({
      key: KEY,
      launched_at: 500
    });
    expect(conversationOf(env)).toBeUndefined();
  });

  test('heads the dispatched prompt with the conversation result block', async () => {
    const env = conversationFixture({ conversation: HANDOFF });
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    const prompt = String(env.launches[0].bead.prompt);
    expect(prompt.startsWith('## 대화 결과\n')).toBe(true);
    expect(prompt).toContain('- 이번 대화의 결과 줄: 인계 · 결과 확인 뒤 커밋');
    expect(prompt).toContain('## 외부 작업 완료');
  });

  test('announces the dispatch once as the Worker continuing with its decision', async () => {
    const env = conversationFixture({ conversation: HANDOFF });
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(
      env.notify.attemptStarted.mock.calls.filter(
        ([input]) => input.kind === 'conversation_return'
      )
    ).toEqual([
      [
        expect.objectContaining({
          bead_id: 'B1',
          decision: '인계 · 결과 확인 뒤 커밋'
        })
      ]
    ]);
  });

  test('treats the handoff as spent when its attempt survived a restart', async () => {
    const env = conversationFixture({ conversation: HANDOFF });
    env.store.appendAttempt(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'dispatched',
        bead_id: 'B1',
        status: 'running',
        conversation_source: { key: KEY, launched_at: 500 }
      }
    });
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.launches).toHaveLength(0);
    expect(env.metadata).not.toHaveProperty('external_wait');
    expect(conversationOf(env)).toBeUndefined();
  });

  test('returns the row and names the refusal when the dispatch is refused', async () => {
    const env = conversationFixture({ conversation: HANDOFF });
    env.admission.validate.mockResolvedValue({
      ok: false,
      reason: 'provider_gate'
    });
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.launches).toHaveLength(0);
    expect(env.metadata.external_wait).toBe(WAIT);
    expect(recordOf(env)).toMatchObject({ stage: 'completing', resume: null });
    expect(env.store.snapshot(WS).conversation_refusals.B1).toMatchObject({
      reason: 'provider_gate',
      kind: 'external_resume'
    });
    expect(conversationOf(env)).toBeUndefined();
  });

  /**
   * A handoff whose dispatch reserved its attempt and then lost the process
   * before the attempt was recorded: the record is back at `completing` with
   * the key re-set, and the conversation record still holds the handoff.
   */
  function interruptedHandoff() {
    const env = conversationFixture({
      conversation: HANDOFF,
      record: {
        stage: 'completing',
        resume: {
          mode: 'fork',
          attempt_id: 'reserved',
          reserved_at: AT,
          launched_at: null,
          session_id: null,
          error: null
        }
      }
    });
    env.metadata.external_wait = WAIT;
    env.panes.rows = [];
    return env;
  }

  test('carries the conversation result into the dispatch a restart settles', async () => {
    const env = interruptedHandoff();

    await env.scheduler.reconcile(WS);

    const prompt = String(env.launches[0]?.bead.prompt);
    const attempt = Object.values(env.store.snapshot(WS).attempts).at(-1);
    expect(prompt.startsWith('## 대화 결과\n')).toBe(true);
    expect(attempt?.conversation_source).toEqual({
      key: KEY,
      launched_at: 500
    });
  });

  test('spends the handoff once a restart settled its reservation', async () => {
    const env = interruptedHandoff();

    await env.scheduler.reconcile(WS);

    expect(env.launches).toHaveLength(1);
    expect(env.store.snapshot(WS).conversation_refusals.B1).toBeUndefined();
    expect(conversationOf(env)).toBeUndefined();
  });

  test('forks the conversation session rather than a newer session_ref entry', async () => {
    const env = conversationFixture({
      conversation: HANDOFF,
      snapshot: {
        session_ref: 'claude:user-session@host; claude:other-session@host'
      }
    });
    fs.writeFileSync(
      path.join(root, '.claude', 'projects', '-repo', 'other-session.jsonl'),
      '{}\n'
    );
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.launches[0]?.settings.resume_session_id).toBe('user-session');
  });

  test('refuses the dispatch when the conversation session transcript is gone', async () => {
    const env = conversationFixture({ conversation: HANDOFF });
    env.store.updateInteractiveSession(WS, KEY, { session_id: 'gone-session' });
    env.panes.rows = [];

    await env.scheduler.reconcileInteractiveSessions(WS);

    expect(env.launches).toHaveLength(0);
    expect(env.store.snapshot(WS).conversation_refusals.B1?.reason).toBe(
      'not_local'
    );
  });
});

/**
 * A session-owned completing wait for B1 with serial lanes pre-placed.
 *
 * @param {{ lane_count?: number, lanes?: Record<string, string[]>, worktree_present?: boolean, observation?: Record<string, any>, deps?: Record<string, any> }} [options]
 */
function laneResumeFixture(options = {}) {
  const transcript_dir = path.join(root, '.claude', 'projects', '-repo');
  fs.mkdirSync(transcript_dir, { recursive: true });
  fs.writeFileSync(path.join(transcript_dir, 'user-session.jsonl'), '{}\n');
  const env = fixture({
    seed_prior: false,
    worktree_present: options.worktree_present,
    observation: options.observation,
    deps: options.deps,
    snapshot: { session_ref: 'claude:user-session@host' },
    record: {
      owner: {
        kind: 'session',
        session_ref: 'claude:user-session@host',
        session_pid: 3333,
        session_start: AT
      }
    }
  });
  if (options.lane_count) {
    env.store.setSerialLaneCount(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      count: options.lane_count
    });
  }
  for (const [lane, bead_ids] of Object.entries(options.lanes || {})) {
    for (const bead_id of bead_ids) {
      env.store.place(WS, {
        expected_revision: env.store.snapshot(WS).revision,
        bead_id,
        lane
      });
    }
  }
  return env;
}

/**
 * A fresh-resume fixture whose worktree preparation awaits: B1 sits at the
 * head of s1, and `onPrepare` runs inside that await, before the worktree
 * appears on disk.
 *
 * @param {{ lane_count: number, lanes: Record<string, string[]> }} options
 * @param {(env: ReturnType<typeof fixture>) => void} onPrepare
 */
function lanePrepareFixture(options, onPrepare) {
  let prepared = false;
  const env = laneResumeFixture({
    ...options,
    worktree_present: false,
    observation: { ok: true },
    deps: { fs: { existsSync: () => prepared } }
  });
  env.worktree.add.mockImplementation(async () => {
    onPrepare(env);
    prepared = true;
    return { path: '/wt/B1', branch: 'B1', base_oid: 'a'.repeat(40) };
  });
  return env;
}

/**
 * @param {ReturnType<typeof fixture>} env
 * @param {string} lane
 * @param {number} [index]
 */
function moveB1ToLane(env, lane, index) {
  env.store.place(WS, {
    expected_revision: env.store.snapshot(WS).revision,
    bead_id: 'B1',
    lane,
    ...(index === undefined ? {} : { index })
  });
}

describe('external wait session resume serial lane (UI-yig0)', () => {
  test('launches a fork resume of a session-owned wait whose bead heads a serial lane', async () => {
    const env = laneResumeFixture({ lanes: { s1: ['B1'] } });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result.ok).toBe(true);
    expect(env.launches).toHaveLength(1);
    expect(env.launches[0].settings.resume_session_id).toBe('user-session');
  });

  test('launches a fresh resume of a session-owned wait whose bead heads a serial lane', async () => {
    const env = laneResumeFixture({ lanes: { s1: ['B1'] } });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result.ok).toBe(true);
    expect(env.launches).toHaveLength(1);
    expect(env.launches[0].settings).not.toHaveProperty('resume_session_id');
  });

  test('refuses the resume with serial_lane_occupied when another lineage occupies the lane', async () => {
    const env = laneResumeFixture({ lanes: { s1: ['B1'] } });
    env.store.appendAttempt(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'other',
        bead_id: 'OTHER',
        status: 'failed',
        serial_lane_id: 's1'
      }
    });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result).toEqual({ ok: false, reason: 'serial_lane_occupied' });
    expect(env.launches).toHaveLength(0);
  });

  test('refuses the resume with serial_lane_not_head when the bead is not the lane head', async () => {
    const env = laneResumeFixture({ lanes: { s1: ['OTHER', 'B1'] } });

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result).toEqual({ ok: false, reason: 'serial_lane_not_head' });
    expect(env.launches).toHaveLength(0);
  });

  test('stamps the waiting lane on the attempt the resume records', async () => {
    const env = laneResumeFixture({ lanes: { s1: ['B1'] } });

    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });

    expect(
      env.store.snapshot(WS).attempts[env.launches[0].reservation.attempt_id]
    ).toMatchObject({ bead_id: 'B1', serial_lane_id: 's1' });
  });

  test('keeps the lane on a relaunch from the resumed attempt', async () => {
    const env = laneResumeFixture({ lanes: { s1: ['B1'] } });
    await env.scheduler.resumeExternalWait(WS, WAIT, { mode: 'fork' });
    const resumed_id = env.launches[0].reservation.attempt_id;
    env.launches[0].events.emit('session_id', 'resumed-session');
    env.launches[0].finish({
      success: false,
      reason: 'hook_bypass_blocked',
      summary: 'blocked'
    });
    await vi.waitFor(() => {
      expect(env.scheduler.isRunning('B1')).toBe(false);
    });
    env.store.updateAttempt(WS, {
      attempt_id: resumed_id,
      patch: { status: 'failed', cause: 'session_failed' }
    });

    const relaunched = await env.scheduler.resume(WS, resumed_id);

    expect(relaunched.ok).toBe(true);
    expect(
      env.store.snapshot(WS).attempts[String(relaunched.attempt_id)]
    ).toMatchObject({ resumed_from: resumed_id, serial_lane_id: 's1' });
  });

  test('launches a session-owned wait resume lane-free when the bead sits in no lane', async () => {
    const env = laneResumeFixture();

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fork'
    });

    expect(result.ok).toBe(true);
    expect(
      env.store.snapshot(WS).attempts[env.launches[0].reservation.attempt_id]
    ).toMatchObject({ serial_lane_id: null });
  });

  test('refuses the resume when the bead moves behind another entry before the prerecord', async () => {
    const env = lanePrepareFixture(
      { lane_count: 2, lanes: { s1: ['B1'], s2: ['OTHER'] } },
      (prepare_env) => moveB1ToLane(prepare_env, 's2')
    );

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result).toEqual({ ok: false, reason: 'serial_lane_not_head' });
    expect(env.store.snapshot(WS).attempts).toEqual({});
    expect(env.launches).toHaveLength(0);
  });

  test('records the new lane when the bead moves to the head of an empty lane before the prerecord', async () => {
    const env = lanePrepareFixture(
      { lane_count: 2, lanes: { s1: ['B1'] } },
      (prepare_env) => moveB1ToLane(prepare_env, 's2', 0)
    );

    const result = await env.scheduler.resumeExternalWait(WS, WAIT, {
      mode: 'fresh'
    });

    expect(result.ok).toBe(true);
    expect(
      env.store.snapshot(WS).attempts[env.launches[0].reservation.attempt_id]
    ).toMatchObject({ serial_lane_id: 's2' });
  });
});
