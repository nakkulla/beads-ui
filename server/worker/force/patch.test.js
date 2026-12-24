/**
 * The escape hatch (worker-force-api §3 `patch`): one path, one value, one
 * ledger entry, and a mark that keeps other work from counting on it.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { MERGE_SHA } from './force-attached-fixture.js';
import {
  SESSION,
  createForceFixture,
  operationRecord
} from './force-fixture.js';
import { DEPLOY_BLOB, createRepoForceFixture } from './force-repo-fixture.js';

const QUEUE = { kind: /** @type {const} */ ('queue') };

/** @type {{ dispose: () => void }[]} */
const fixtures = [];

/** @param {Parameters<typeof createForceFixture>[0]} [options] */
function fixture(options) {
  const made = createForceFixture(options);
  fixtures.push(made);
  return made;
}

afterEach(() => {
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

const FORCED = {
  request_id: 'request-earlier',
  action: 'pass',
  actor: SESSION,
  reason: '시험',
  skipped_checks: [],
  at: 100
};

/** A deployment asked for in the settings, still waiting its turn. */
const ASKED = {
  repo_id: '/repo',
  request_id: 'settings-request-1',
  operation_id: 'manual-1',
  placement: 'normal',
  order: 1,
  requested_at: 100,
  execution_id: null
};

describe('forced patch', () => {
  test('changes one path and keeps the earlier value in the same write', async () => {
    const { force, restart } = fixture({
      queue: { attempts: {}, serial_lanes: [] }
    });

    const answer = await force(QUEUE, 'patch', {
      request_id: 'patch-merge-shelved',
      path: ['merge_shelved', 'UI-1'],
      value: { at: 5 },
      reason: '보관 표시가 남아 있었다'
    });

    expect(answer.outcome).toBe('applied');
    const { queue } = restart();
    expect(queue().merge_shelved).toEqual({ 'UI-1': { at: 5 } });
    expect(queue().force_patches).toMatchObject([
      {
        request_id: 'patch-merge-shelved',
        path: ['merge_shelved', 'UI-1'],
        before: null,
        after: { at: 5 },
        actor: SESSION,
        reason: '보관 표시가 남아 있었다'
      }
    ]);
  });

  test.each([
    {
      name: 'a value the queue would drop',
      path: ['merge_shelved', 'UI-1'],
      value: 'yes',
      reason: 'patch_value_dropped'
    },
    {
      name: 'a place the queue does not have',
      path: ['attempts', 'UI-9-1', 'status'],
      value: 'stopped',
      reason: 'patch_path_unknown'
    },
    {
      name: 'the ledger itself',
      path: ['force_patches'],
      value: [],
      reason: 'patch_path_protected'
    },
    {
      name: 'the forced mark of an operation',
      path: ['repo_operations', 'dep', 'forced'],
      value: null,
      reason: 'patch_path_protected'
    },
    {
      name: 'an operation without the forced mark it has',
      path: ['repo_operations', 'dep'],
      value: operationRecord({ state: 'failed' }),
      reason: 'patch_path_protected'
    },
    {
      name: 'the forced mark of a deployment asked for by hand',
      path: ['manual_deploy_requests', '0', 'forced'],
      value: true,
      reason: 'patch_path_protected'
    },
    {
      name: 'a list of requests that says one was forced',
      path: ['manual_deploy_requests'],
      value: [{ ...ASKED, forced: true }],
      reason: 'patch_path_protected'
    }
  ])('writes nothing for $name', async ({ path, value, reason }) => {
    const { force, queue } = fixture({
      queue: {
        repo_operations: {
          dep: operationRecord({ state: 'failed', forced: FORCED })
        },
        manual_deploy_requests: [ASKED]
      }
    });
    const before = queue();

    const answer = await force(QUEUE, 'patch', { path, value });

    expect(answer).toMatchObject({ outcome: 'failed', failure: { reason } });
    expect(queue().merge_shelved).toEqual(before.merge_shelved);
    expect(queue().repo_operations).toEqual(before.repo_operations);
    expect(queue().manual_deploy_requests).toEqual(
      before.manual_deploy_requests
    );
    expect(queue().force_patches).toEqual([]);
  });

  test('keeps a success it wrote from delivering another Bead', async () => {
    const made = createRepoForceFixture({
      queue: (repo_id) => ({
        repo_operations: {
          dep: operationRecord({
            repo_id,
            subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }],
            effective_base_sha: MERGE_SHA,
            target_sha: MERGE_SHA,
            script_blob_sha: DEPLOY_BLOB,
            state: 'failed',
            started_at: 100,
            finished_at: 200,
            exit_code: 1
          })
        }
      })
    });
    fixtures.push(made);
    const { att, force, queue } = made;
    const coordinator = att.repoOperationCoordinator;
    const subject = { target_base: 'main', merged_sha: MERGE_SHA };

    const answer = await force(QUEUE, 'patch', {
      path: ['repo_operations', 'dep', 'state'],
      value: 'succeeded'
    });
    const own = await coordinator.deploymentEvidence('dep', {
      ...subject,
      link_bead_id: 'UI-1'
    });
    const other = await coordinator.deploymentEvidence('dep', {
      ...subject,
      link_bead_id: 'UI-2'
    });

    expect(answer.outcome).toBe('applied');
    expect(queue().repo_operations.dep.patched).toBeDefined();
    expect(own.state).toBe('succeeded');
    expect(other).toMatchObject({
      state: 'failed',
      code: 'repo_operation_patched'
    });
  });

  test('starts a real deployment for another Bead at the same commit', async () => {
    const made = createRepoForceFixture({});
    fixtures.push(made);
    const { att, force, queue, runs, exit } = made;
    const { ensureDeploy } = att.repoOperationCoordinator;
    const first = await ensureDeploy({
      target_base: 'main',
      target_sha: MERGE_SHA,
      subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }]
    });
    await exit(1);
    await exit(1);
    await force(QUEUE, 'patch', {
      path: ['repo_operations', first.operation_id, 'state'],
      value: 'succeeded'
    });
    const before = runs.length;

    const second = await ensureDeploy({
      target_base: 'main',
      target_sha: MERGE_SHA,
      subjects: [{ bead_id: 'UI-2', merged_sha: MERGE_SHA }]
    });

    expect(second.operation_id).not.toBe(first.operation_id);
    expect(runs).toHaveLength(before + 1);
    expect(queue().repo_operations[second.operation_id].patched).toBe(
      undefined
    );
  });
});
