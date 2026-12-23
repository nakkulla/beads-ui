import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createQueueStore } from './queue-store.js';

describe('RepoOperation store', () => {
  /** @param {string} value - One hexadecimal digit. */
  const sha = (value) => value.repeat(40);

  /**
   * @param {ReturnType<typeof createQueueStore>} store - Queue store.
   * @param {string} workspace - Test workspace.
   * @param {string} operation_id - Operation identity.
   * @param {string} [bead_id] - Subject bead.
   */
  function prerecord(store, workspace, operation_id, bead_id = 'UI-a') {
    return store.ensureRepoOperation(workspace, {
      operation_id,
      repo_id: 'repo-a',
      kind: 'deploy',
      subjects: [{ bead_id, merged_sha: sha('a') }],
      effective_base_sha: sha('b'),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: sha('c')
    });
  }

  it('prerecords a deploy operation before a runner can spawn', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });

    const result = store.ensureRepoOperation(workspace, {
      operation_id: 'deploy-a',
      repo_id: 'repo-a',
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-a', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40)
    });

    expect(result.ok).toBe(true);
    expect(result.queue.repo_operations['deploy-a'].state).toBe('queued');
  });

  it('retains the first pressure deadline through a duplicate and a reload', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const load = () =>
      createQueueStore({ filePathFor: (dir) => path.join(dir, 'queue.json') });
    const store = load();
    const operation_id = 'deploy-a';
    const first = prerecord(store, workspace, operation_id).queue
      .repo_operations[operation_id];
    const resource_wait = {
      wait_started_ms: 10000,
      wait_deadline_ms: 130000,
      next_check_ms: 15000,
      wait_reason: /** @type {const} */ ('cpu_delay')
    };

    store.setDeployPressureWait(workspace, operation_id, resource_wait);
    prerecord(store, workspace, operation_id);
    const current = load().snapshot(workspace).repo_operations[operation_id];

    expect(current).toMatchObject({
      state: 'queued',
      attempt_id: first.attempt_id,
      retry: null,
      resource_wait
    });
    expect(current.deploy_launch_requested_at).toBeUndefined();
  });

  it('preserves the original progress budget across claim, duplicate and reload', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const load = () =>
      createQueueStore({
        filePathFor: (root) => path.join(root, 'queue.json')
      });
    const store = load();
    const input = {
      operation_id: 'v',
      repo_id: 'repo-a',
      kind: /** @type {const} */ ('verify'),
      subjects: [{ bead_id: 'UI-a', merged_sha: sha('a') }],
      effective_base_sha: sha('b'),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: sha('c')
    };
    const record = store.ensureRepoOperation(workspace, {
      ...input,
      verify_wait_timeout_ms: 4321,
      timeout_mode: 'progress',
      timeout_ms: 4321
    }).queue.repo_operations.v;

    store.claimRepoOperationLaunch(workspace, {
      operation_id: 'v',
      attempt_id: record.attempt_id
    });
    store.ensureRepoOperation(workspace, {
      ...input,
      timeout_mode: 'total',
      timeout_ms: 9999
    });
    const restored = load().snapshot(workspace).repo_operations.v;

    expect(restored).toMatchObject({
      timeout_mode: 'progress',
      timeout_ms: 4321
    });
    expect(restored).not.toHaveProperty('verify_wait_timeout_ms');
  });

  it('keeps cancellation terminal across restart, stale settlement and duplicate submission', () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'cancel-store-'));
    const filePathFor = () => path.join(workspace, 'queue.json');
    const store = createQueueStore({ filePathFor });
    const { queue } = prerecord(store, workspace, 'deploy-a');
    const { attempt_id } = queue.repo_operations['deploy-a'];

    const result = store.cancelRepoOperation(workspace, {
      operation_id: 'deploy-a',
      repo_id: 'repo-a',
      expected_revision: queue.revision,
      canCancel: () => true
    });
    const restored = createQueueStore({ filePathFor });
    restored.settleRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 0,
      signal: null
    });
    prerecord(restored, workspace, 'deploy-a');

    expect(result.ok).toBe(true);
    expect(
      restored.snapshot(workspace).repo_operations['deploy-a']
    ).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'user_request',
      finished_at: expect.any(Number),
      exit_code: null
    });
  });

  it('adopts exact input, coalesces only queued subjects, and persists it', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');

    prerecord(store, workspace, 'deploy-a', 'UI-b');
    expect(
      store.snapshot(workspace).repo_operations['deploy-a'].subjects
    ).toHaveLength(2);

    store.startRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id:
        store.snapshot(workspace).repo_operations['deploy-a'].attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/log'
    });
    prerecord(store, workspace, 'deploy-a', 'UI-c');
    expect(
      store.snapshot(workspace).repo_operations['deploy-a'].subjects
    ).toHaveLength(2);
    expect(
      JSON.parse(readFileSync(path.join(workspace, 'queue.json'), 'utf8'))
        .repo_operations['deploy-a']
    ).toBeTruthy();
  });

  it('reads a stored bootstrap_provenance key and drops it on the next write', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const file = path.join(workspace, 'queue.json');
    const writer = createQueueStore({ filePathFor: () => file });
    prerecord(writer, workspace, 'deploy-a');
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    stored.repo_operations['deploy-a'].bootstrap_provenance = {
      approved_source_path: 'docs/spec.md',
      approved_source_sha: sha('d'),
      requested_by: 'operator',
      requested_at: 1
    };
    writeFileSync(file, JSON.stringify(stored));
    const store = createQueueStore({ filePathFor: () => file });

    const read = store.snapshot(workspace).repo_operations['deploy-a'];
    prerecord(store, workspace, 'deploy-b');

    expect(read.script_blob_sha).toBe(sha('c'));
    expect(read).not.toHaveProperty('bootstrap_provenance');
    expect(
      JSON.parse(readFileSync(file, 'utf8')).repo_operations['deploy-a']
    ).not.toHaveProperty('bootstrap_provenance');
  });

  it('marks a failed row as acknowledged without changing its state', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');
    const attempt_id =
      store.snapshot(workspace).repo_operations['deploy-a'].attempt_id;
    store.settleRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 2,
      signal: null
    });

    const result = store.dismissRepoOperation(workspace, {
      operation_id: 'deploy-a'
    });

    expect([
      result.ok,
      result.queue.repo_operations['deploy-a'].state,
      result.queue.repo_operations['deploy-a'].dismissed?.by
    ]).toEqual([true, 'failed', 'user']);
  });

  it('keeps the failed state and evidence when a row is acknowledged', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');
    const attempt_id =
      store.snapshot(workspace).repo_operations['deploy-a'].attempt_id;
    store.settleRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 2,
      signal: null
    });

    const result = store.dismissRepoOperation(workspace, {
      operation_id: 'deploy-a'
    });

    expect(result.queue.repo_operations['deploy-a'].state).toBe('failed');
    expect(
      Object.hasOwn(result.queue.repo_operations['deploy-a'], 'repair')
    ).toBe(false);
  });

  it('refuses to acknowledge a row that is not failed', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');

    const result = store.dismissRepoOperation(workspace, {
      operation_id: 'deploy-a'
    });

    expect(result.ok).toBe(false);
  });

  it('refuses a second acknowledgement of the same row', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');
    const attempt_id =
      store.snapshot(workspace).repo_operations['deploy-a'].attempt_id;
    store.settleRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 2,
      signal: null
    });
    store.dismissRepoOperation(workspace, { operation_id: 'deploy-a' });

    const result = store.dismissRepoOperation(workspace, {
      operation_id: 'deploy-a'
    });

    expect(result.ok).toBe(false);
  });

  it('survives a reload with its acknowledgement intact', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const filePathFor = (/** @type {string} */ root) =>
      path.join(root, 'queue.json');
    const store = createQueueStore({ filePathFor });
    prerecord(store, workspace, 'deploy-a');
    const attempt_id =
      store.snapshot(workspace).repo_operations['deploy-a'].attempt_id;
    store.settleRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 2,
      signal: null
    });
    store.dismissRepoOperation(workspace, { operation_id: 'deploy-a' });

    const reloaded = createQueueStore({ filePathFor });

    expect(
      reloaded.snapshot(workspace).repo_operations['deploy-a'].dismissed?.by
    ).toBe('user');
  });

  it('records retry pending without consuming the retry key', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');
    const attempt_id =
      store.snapshot(workspace).repo_operations['deploy-a'].attempt_id;
    store.startRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/retry.log',
      target_sha: sha('d')
    });

    store.deferRepoOperationRetry(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: sha('e') + sha('e').slice(0, 24),
        detail: '',
        interrupted: false
      }
    });

    expect(store.snapshot(workspace).repo_operations['deploy-a']).toMatchObject(
      {
        state: 'retry_pending',
        retry: {
          consumed_key: null,
          first_failure: { code: 'script_failed' }
        }
      }
    );
  });

  it('consumes the retry key before returning the operation to queued', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');
    const attempt_id =
      store.snapshot(workspace).repo_operations['deploy-a'].attempt_id;
    store.startRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/retry.log',
      target_sha: sha('d')
    });
    store.deferRepoOperationRetry(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: sha('e') + sha('e').slice(0, 24),
        detail: '',
        interrupted: false
      }
    });

    store.consumeRepoOperationRetry(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      consumed_key: [attempt_id, sha('d'), `${sha('c')}:100755`]
    });

    expect(store.snapshot(workspace).repo_operations['deploy-a']).toMatchObject(
      {
        state: 'queued',
        retry: {
          consumed_key: [attempt_id, sha('d'), `${sha('c')}:100755`]
        }
      }
    );
  });

  it('never fills an unknown first failure with the failure that ended the repeat', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const load = () =>
      createQueueStore({ filePathFor: (dir) => path.join(dir, 'queue.json') });
    const store = load();
    prerecord(store, workspace, 'deploy-a');

    store.settleRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id:
        store.snapshot(workspace).repo_operations['deploy-a'].attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: sha('e') + sha('e').slice(0, 24),
        detail: '',
        interrupted: false
      },
      retry_outcome: 'consumed'
    });

    for (const saved of [store, load()]) {
      expect(
        saved.snapshot(workspace).repo_operations['deploy-a'].retry
      ).toMatchObject({
        outcome: 'consumed',
        first_failure: null,
        first_fingerprint: null
      });
    }
  });

  it('records flake absorption when the consumed retry succeeds', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    prerecord(store, workspace, 'deploy-a');
    const attempt_id =
      store.snapshot(workspace).repo_operations['deploy-a'].attempt_id;
    store.startRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/retry.log',
      target_sha: sha('d')
    });
    const first_fingerprint = sha('e') + sha('e').slice(0, 24);
    store.deferRepoOperationRetry(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: first_fingerprint,
        detail: '',
        interrupted: false
      }
    });
    store.consumeRepoOperationRetry(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      consumed_key: [attempt_id, sha('d'), `${sha('c')}:100755`]
    });
    store.startRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 2 },
      log_path: '/tmp/retry.log',
      target_sha: sha('d')
    });

    store.settleRepoOperation(workspace, {
      operation_id: 'deploy-a',
      attempt_id,
      exit_code: 0,
      signal: null
    });

    expect(store.snapshot(workspace).repo_operations['deploy-a']).toMatchObject(
      {
        state: 'succeeded',
        retry: {
          absorbed: {
            first_failure: { code: 'script_failed' },
            first_fingerprint
          }
        }
      }
    );
  });

  it('issues a monotonic manual deploy run number and persists it', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });

    const first = store.issueManualDeployRun(workspace);
    const second = store.issueManualDeployRun(workspace);

    expect([
      first.ok,
      first.queue.manual_deploy_seq,
      second.queue.manual_deploy_seq
    ]).toEqual([true, 1, 2]);
    expect(
      JSON.parse(readFileSync(path.join(workspace, 'queue.json'), 'utf8'))
        .manual_deploy_seq
    ).toBe(2);
  });

  it('persists the manual provenance of an operation and reloads it', () => {
    const workspace = mkdtempSync(
      path.join(os.tmpdir(), 'repo-operation-store-')
    );
    const store = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    });
    store.ensureRepoOperation(workspace, {
      operation_id: 'deploy-manual',
      repo_id: 'repo-a',
      kind: 'deploy',
      subjects: [{ bead_id: 'manual', merged_sha: sha('a') }],
      effective_base_sha: sha('b'),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: sha('c'),
      source: 'manual',
      manual_run_id: 4
    });
    prerecord(store, workspace, 'deploy-auto');

    const reloaded = createQueueStore({
      filePathFor: (root) => path.join(root, 'queue.json')
    }).snapshot(workspace);

    expect([
      reloaded.repo_operations['deploy-manual'].source,
      reloaded.repo_operations['deploy-manual'].manual_run_id,
      reloaded.repo_operations['deploy-auto'].source,
      reloaded.repo_operations['deploy-auto'].manual_run_id
    ]).toEqual(['manual', 4, 'automatic', null]);
  });
});
