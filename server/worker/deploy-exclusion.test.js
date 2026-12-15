import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { deploymentFixture } from './deploy-exclusion-fixture.js';
import { exclusionHistory } from './deploy-exclusion.js';

/** @type {string} */
let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'exclusion-'));
});
afterEach(() => removeTempDir(root));

test('locks a launched deployment without presenting the lock as live progress', async () => {
  const env = await deploymentFixture(root);
  const queue = structuredClone(env.snapshot());
  Object.assign(queue.repo_operations[env.ids.a], {
    state: 'running',
    execution_hold: 'deployment_unconfirmed',
    exit_code: 0
  });

  const card = env.coordinator.deployCards(queue)[env.ids.a];

  expect(card).toMatchObject({ action: null, reason: '' });
});

test('cancels an ordinary wait without releasing cleanup or touching a sibling', async () => {
  const env = await deploymentFixture(root);
  const before = env.snapshot();
  const request = env.requestFor('b');
  expect(env.coordinator.deployCards(before)[env.ids.b].action).toBe('cancel');
  expect(
    (
      await env.coordinator.excludeDeploy('cancel', {
        ...request,
        target_base: 'other'
      })
    ).applied
  ).toBe(false);
  expect(
    (
      await env.coordinator.excludeDeploy('cancel', {
        ...request,
        expected_revision: 0
      })
    ).applied
  ).toBe(false);

  const result = await env.coordinator.excludeDeploy('cancel', request);
  const { snapshot, coordinator } = env.open();
  await coordinator.reconcile(root);

  expect(result.applied).toBe(true);
  expect(snapshot().repo_operations[env.ids.b]).toMatchObject({
    state: 'cancelled',
    cancellation_reason: 'user_request'
  });
  expect(snapshot().attempts).toEqual(before.attempts);
  expect(snapshot().repo_operations[env.ids.c]).toEqual(
    before.repo_operations[env.ids.c]
  );
  expect(env.starts).toEqual([]);
});

test.each([
  'busy',
  'lost',
  'read_error',
  'bad_receipt',
  'shared',
  'remote',
  'base',
  'state',
  'launch',
  'exit',
  'stale',
  'replacement'
])('refuses prelaunch exclusion without writing on %s', async (field) => {
  const env = await deploymentFixture(root);
  const request = env.requestFor('a');
  if (field === 'launch' || field === 'exit') {
    env.markers.set(env.ids.a, { [field]: { pid: 12 } });
  } else if (field === 'stale') {
    env.controls.beforeRead = () => {
      env.store.claimEarlyDiagnosis(root, env.ids.a);
    };
  } else if (field === 'replacement') {
    env.store.updateAttempt(root, {
      attempt_id: 'Demo-a-1',
      patch: { dismissed_at: 1 }
    });
    request.expected_revision = env.snapshot().revision;
  } else {
    Object.assign(env.controls, {
      [field]:
        field === 'remote'
          ? false
          : ['state', 'base'].includes(field)
            ? 'other'
            : true
    });
  }
  const before = env.snapshot();

  const outcome = await env.coordinator.excludeDeploy('skip-deploy', request);

  expect(outcome.applied).toBe(false);
  expect(env.snapshot().revision).toBe(
    before.revision + (field === 'stale' ? 1 : 0)
  );
  expect(env.snapshot().repo_operations[env.ids.a]).toMatchObject({
    state: 'queued',
    hold_reason: 'deployment_exit_missing'
  });
  expect(env.starts).toEqual([]);
});

test.each([
  'source',
  'started_at',
  'finished_at',
  'retry',
  'subjects',
  'process_identity',
  'log_path',
  'signal',
  'deploy_launch_requested_at',
  'exit_code',
  'manual_run_id',
  'timeout_mode',
  'retry_of',
  'superseded_by'
])(
  'keeps malformed %s ineligible across normalization and later writes',
  async (field) => {
    const env = await deploymentFixture(root);
    const disk = JSON.parse(fs.readFileSync(env.file, 'utf8'));
    const operation = disk.repo_operations[env.ids.a];
    if (field === 'subjects') {
      operation.subjects.push({});
    } else if (field === 'started_at') {
      delete operation.started_at;
    } else {
      operation[field] = {};
    }
    fs.writeFileSync(env.file, JSON.stringify(disk));
    const first = env.open();
    first.store.claimEarlyDiagnosis(root, env.ids.a);
    const restored = env.open();
    const before = restored.snapshot();

    const outcome = await restored.coordinator.excludeDeploy('skip-deploy', {
      ...env.requestFor('a'),
      expected_revision: before.revision
    });

    expect(outcome.applied).toBe(false);
    expect(restored.snapshot()).toEqual(before);
  }
);

test('preserves the recorded skip through duplicate requests, restart and ordered successors', async () => {
  const env = await deploymentFixture(root);
  const request = env.requestFor('a');
  const skip = () => env.coordinator.excludeDeploy('skip-deploy', request);
  const [first, second, confirmation, cancellation] = await Promise.all([
    skip(),
    skip(),
    env.coordinator.confirmDeployment({ ...request, repo_id: root }),
    env.coordinator.cancel(request.operation_id, request.expected_revision),
    env.coordinator.reconcile(root)
  ]);
  expect(first.applied).toBe(true);
  expect(confirmation.ok).toBe(false);
  expect(cancellation.ok).toBe(false);
  expect(second).toMatchObject({ applied: true, replayed: true });
  const { coordinator, snapshot } = env.open();
  const revision = snapshot().revision;
  expect(await coordinator.excludeDeploy('skip-deploy', request)).toMatchObject(
    { replayed: true }
  );
  expect(
    (
      await coordinator.excludeDeploy('skip-deploy', {
        ...request,
        target_base: 'other'
      })
    ).applied
  ).toBe(false);
  expect(
    (
      await coordinator.excludeDeploy('skip-deploy', {
        ...request,
        request_id: 'different',
        expected_revision: revision
      })
    ).applied
  ).toBe(false);
  expect(snapshot().revision).toBe(revision);
  expect(exclusionHistory(snapshot(), request.bead_id)).toHaveLength(1);
  await coordinator.reconcile(root);
  expect(env.starts).toEqual(['b'.repeat(40)]);
  env.finish('b');
  await coordinator.reconcile(root);
  await coordinator.reconcile(root);
  expect(env.starts).toEqual(['b'.repeat(40), 'c'.repeat(40)]);
  env.finish('c', 1);
  await coordinator.reconcile(root);
  const prior = await coordinator.deploymentEvidence(env.ids.a, request);
  await coordinator.ensureDeploy({
    target_base: 'main',
    target_sha: request.target_sha,
    subjects: [request],
    retry_authorized: true
  });

  expect(prior).toMatchObject({
    state: 'failed',
    code: 'repo_operation_cancelled'
  });
  expect(snapshot().repo_operations[env.ids.a]).toMatchObject({
    state: 'cancelled',
    cancellation_reason: 'deploy_skipped',
    exit_code: null,
    started_at: null,
    deploy_exclusion: {
      request_id: 'test-a',
      hold_reason: 'deployment_exit_missing'
    }
  });
  expect(Object.keys(snapshot().repo_operations)).toHaveLength(3);
  expect(env.starts).toEqual(['b'.repeat(40), 'c'.repeat(40)]);
});

test('preserves a skipped deployment when a concurrent manual run covers an earlier failure', async () => {
  const env = await deploymentFixture(root);
  const { coordinator, store, snapshot, ids } = env;
  for (const key of ['b', 'c']) {
    await coordinator.cancel(ids[key], snapshot().revision);
  }
  const ancestor = '1'.repeat(40);
  const prior = store.ensureRepoOperation(root, {
    operation_id: 'prior',
    repo_id: root,
    kind: 'deploy',
    target_base: 'main',
    target_sha: ancestor,
    effective_base_sha: ancestor,
    subjects: [{ bead_id: 'Demo-prior', merged_sha: ancestor }],
    script_mode: '100755',
    script_blob_sha: 'd'.repeat(40)
  });
  store.settleRepoOperation(root, {
    operation_id: 'prior',
    attempt_id: prior.queue.repo_operations.prior.attempt_id,
    exit_code: 1,
    signal: null
  });
  const request = env.requestFor('a');
  env.controls.tip = request.target_sha;
  expect((await coordinator.runManualDeploy()).ok).toBe(false);

  const [skip, manual] = await Promise.all([
    coordinator.excludeDeploy('skip-deploy', request),
    coordinator.runManualDeploy()
  ]);
  expect(skip.applied).toBe(true);
  if (!manual.ok) {
    throw new Error(manual.reason);
  }
  ids.manual = manual.operation_id;
  env.finish('manual');
  await coordinator.reconcile(root);
  const restored = env.open();
  const operations = restored.snapshot().repo_operations;

  expect(operations[manual.operation_id]).toMatchObject({
    state: 'succeeded',
    source: 'manual'
  });
  expect(operations.prior.superseded_by).toBe(manual.operation_id);
  expect(operations[ids.a]).toMatchObject({
    state: 'cancelled',
    superseded_by: null,
    deploy_exclusion: { request_id: request.request_id }
  });
  expect(exclusionHistory(restored.snapshot(), request.bead_id)).toHaveLength(
    1
  );
  expect(
    await restored.coordinator.deploymentEvidence(ids.a, request)
  ).toMatchObject({ state: 'failed', code: 'repo_operation_cancelled' });
  expect(env.starts).toEqual([request.target_sha]);
  expect(env.markers.has(ids.a)).toBe(false);
});

test('leaves a held request intact when durable storage refuses the change', async () => {
  const env = await deploymentFixture(root);
  const before = env.snapshot();
  fs.renameSync(env.file, env.file + '.old');
  fs.mkdirSync(env.file);

  const outcome = await env.coordinator.excludeDeploy(
    'skip-deploy',
    env.requestFor('a')
  );

  expect(outcome.applied).toBe(false);
  expect(env.snapshot()).toEqual(before);
  expect(env.starts).toEqual([]);
});
