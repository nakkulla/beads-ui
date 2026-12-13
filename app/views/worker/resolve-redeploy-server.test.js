// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { getWorkerRuntime } from '../../../server/worker/runtime.js';
import { createTmuxLauncher } from '../../../server/worker/tmux-launcher.js';
import { setConnWorkspace } from '../../../server/ws/context.js';
import {
  bridgeProjection,
  deploymentProjection,
  handleWorkerResolveInSession
} from '../../../server/ws/worker-handlers.js';

const sha = 'a'.repeat(40);
const base = {
  schema: 1,
  kind: 'deploy',
  repo_id: 'repo',
  target_base: 'main',
  target_sha: sha,
  subjects: [{ bead_id: 'A', merged_sha: sha }]
};
const old = {
  ...base,
  state: 'failed',
  attempt_id: 'one',
  failure: { code: 'script_failed', detail: '{"old":"/tmp/log"} token=hidden' }
};
const retry = { ...base, state: 'running', attempt_id: 'two', retry_of: 'old' };
const queue = {
  root_dir: 'repo',
  revision: 4,
  pr_wait: [
    {
      bead_id: 'A',
      merge_sha: sha,
      cleanup_cursor: 'repo_operations',
      target_base: 'main'
    }
  ],
  pr_observations: { A: { gate: { tier: 'merged' } } },
  cleanup_failed: {
    A: {
      step: 'repo_operations',
      deploy_operation_id: 'old',
      reason: '{"old":"/tmp/log"}'
    }
  }
};

test('never launches or switches windows on repeated failed focus requests', async () => {
  const runtime = getWorkerRuntime();
  const window = {
    bead_id: 'A',
    state: 'live',
    launched_at: 1,
    settled_at: null
  };
  vi.spyOn(runtime.humanWaitStore, 'blocks').mockReturnValue(false);
  vi.spyOn(runtime.queueStore, 'snapshot').mockReturnValue(
    /** @type {any} */ ({
      revision: 4,
      interactive_sessions: {
        'A:resolve': { ...window, kind: 'resolve', tmux_window: 'chosen' },
        'A:inquiry': { ...window, kind: 'inquiry', tmux_window: 'other' }
      }
    })
  );
  const focus = vi
    .spyOn(runtime.interactiveLauncher, 'focusRunning')
    .mockResolvedValue(/** @type {any} */ ({ ok: false }));
  const launch = vi
    .spyOn(runtime.resolveSession, 'resolve')
    .mockRejectedValue(new Error('unexpected launch'));
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: '/repo', db_path: '' });

  for (const id of ['first', 'second']) {
    await handleWorkerResolveInSession(socket, {
      id,
      type: 'worker-resolve-in-session',
      payload: {
        bead_id: 'A',
        expected_revision: 4,
        focus_only: 'resolve',
        focus_started: 1
      }
    });
  }

  expect(focus.mock.calls.map(([input]) => input.window_name)).toEqual([
    'chosen',
    'chosen'
  ]);
  expect(launch).not.toHaveBeenCalled();
  expect(socket.send).toHaveBeenCalledTimes(2);
});

test('folds retry history after cleanup removes the PR row', () => {
  const repo_operations = { old, retry: { ...retry, state: 'succeeded' } };

  const projection = deploymentProjection(
    { repo_operations },
    'repo',
    repo_operations
  );

  expect(projection.repo_operations.map((card) => card.operation_id)).toEqual([
    'retry'
  ]);
  expect(projection.repo_operations[0].deployment.evidence.join('')).toContain(
    '[redacted]'
  );
});

test.each([true, false])(
  'distinguishes a missing thread file from a thread without its URL (active=%s)',
  (active) => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-'));
    try {
      const launcher = createTmuxLauncher({ bridgeStateDir: dir });
      const record = { kind: 'resolve', state: 'live', session_id: 'id' };
      const read = () =>
        bridgeProjection({
          ...launcher,
          bridgeActive: () => active
        }).sessionDiscord(record);
      const file = join(dir, 'threads.json');

      expect(read()).toMatchObject({
        discord_state: active ? 'pending' : 'stopped'
      });
      writeFileSync(file, '{"id":{"thread_id":"2","url":null}}');
      expect(read()).toMatchObject({
        discord_state: active ? 'checking' : 'stopped'
      });
      rmSync(file);
      expect(read()).toMatchObject({
        discord_state: active ? 'pending' : 'stopped',
        discord_url: null
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test('distinguishes unreadable bridge records, empty records, invalid addresses and recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-'));
  try {
    let mtime = 0;
    const launcher = createTmuxLauncher({
      bridgeStateDir: dir,
      statFile: () => ({ mtimeMs: mtime }),
      now: () => mtime
    });
    /** @param {string} json */
    function read(json) {
      writeFileSync(join(dir, 'threads.json'), json);
      mtime++;
      return bridgeProjection(launcher).sessionDiscord({
        kind: 'resolve',
        state: 'live',
        session_id: 'id'
      });
    }

    expect(read('{')).toMatchObject({ discord_state: 'unreadable' });
    expect(read('{}')).toMatchObject({ discord_state: 'pending' });
    expect(
      read('{"id":{"thread_id":"3","url":"https://discord.com/channels/1/2"}}')
    ).toMatchObject({ discord_state: 'invalid', discord_url: null });
    expect(
      read(
        '{"id":{"thread_id":"2","guild_id":"3","url":"https://discord.com/channels/1/2"}}'
      )
    ).toMatchObject({ discord_state: 'invalid', discord_url: null });
    expect(
      read('{"id":{"thread_id":"2","url":"https://example.org"}}')
    ).toMatchObject({ discord_state: 'invalid', discord_url: null });
    expect(
      read('{"id":{"thread_id":"2","url":"https://discord.com/channels/1/2"}}')
    ).toMatchObject({
      discord_state: 'ready',
      discord_url: 'https://discord.com/channels/1/2'
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(['queued', 'running', 'succeeded', 'failed'])(
  'keeps only the current deployment after trimming (%s)',
  (state) => {
    const raw = {
      ...queue,
      repo_operations: { retry: { ...retry, state }, old }
    };

    const snapshot = deploymentProjection(raw, 'repo', {});

    expect(snapshot.repo_operations.map((card) => card.operation_id)).toEqual([
      'retry'
    ]);
    expect(snapshot.cleanup_failed.A?.deploy_operation_id).toBe(
      ['failed', 'succeeded'].includes(state) ? 'retry' : undefined
    );
    expect(JSON.stringify(snapshot.repo_operations)).toContain('[redacted]');
    expect(raw.cleanup_failed.A.deploy_operation_id).toBe('old');
  }
);

test('recognizes coverage without treating the covering operation as a retry', () => {
  const repo_operations = {
    old: { ...old, superseded_by: 'success' },
    success: {
      ...base,
      target_sha: 'b'.repeat(40),
      attempt_id: 'new',
      state: 'succeeded',
      subjects: []
    }
  };

  const projection = deploymentProjection(
    { ...queue, repo_operations },
    'repo',
    repo_operations
  );

  expect(projection.cleanup_failed.A).toMatchObject({
    step: 'repo_operations',
    deploy_operation_id: 'success'
  });
  expect(JSON.stringify(projection.cleanup_failed)).not.toContain('/tmp/log');
  expect(projection.repo_operations[0].deployment).toMatchObject({
    covered: true,
    retry: false
  });
});

test('retains the previous invocation as evidence when the same operation retries', () => {
  const repo_operations = {
    old: {
      ...old,
      state: 'running',
      retry: {
        first_failure: old.failure,
        consumed_key: ['a', 'b', 'c'],
        first_failed_at: 20
      }
    }
  };

  const projection = deploymentProjection(
    { ...queue, repo_operations },
    'repo',
    {}
  );

  expect(projection.cleanup_failed).toEqual({});
  expect(projection.repo_operations[0].deployment.invocation).toMatchObject({
    attempt_id: 'one',
    retried: true,
    first_failed_at: 20
  });
  expect(projection.repo_operations[0].retry.first_failure.detail).toContain(
    '[redacted]'
  );
});

test('preserves a distinct branch cleanup failure after deployment succeeds', () => {
  const repo_operations = { old, retry: { ...retry, state: 'succeeded' } };
  const cleanup_failed = { A: { step: 'branch_cleanup', reason: 'dirty' } };

  const projection = deploymentProjection(
    { ...queue, repo_operations, cleanup_failed },
    'repo',
    repo_operations
  );

  expect(projection.cleanup_failed).toEqual(cleanup_failed);
  expect(projection.repo_operations.map((card) => card.operation_id)).toEqual([
    'retry'
  ]);
});

test('rejects a cyclic retry chain', () => {
  const repo_operations = {
    old: { ...old, retry_of: 'retry' },
    retry: { ...retry, state: 'failed' }
  };

  const projection = deploymentProjection(
    { ...queue, repo_operations },
    'repo',
    repo_operations
  );

  expect(projection.cleanup_failed.A.deploy_operation_id).toBe('old');
  expect(projection.repo_operations).toHaveLength(2);
});

test.each([
  { repo_id: 'other' },
  { target_base: 'other' },
  { target_sha: 'b'.repeat(40) },
  { retry_of: 'missing' }
])('preserves independent failures for %o', (patch) => {
  const repo_operations = { old, retry: { ...retry, ...patch } };

  const projected = deploymentProjection(
    { ...queue, repo_operations },
    'repo',
    repo_operations
  );

  expect(projected.cleanup_failed.A.deploy_operation_id).toBe('old');
});
