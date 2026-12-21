import { expect, test } from 'vitest';
import { buildPlanGroupIndex } from '../../app/utils/plan-group.js';
import {
  completeProvider,
  publishComparison
} from '../../test/shared-comparison.js';
import { sharedFixture } from '../../test/shared-group.js';
import { createQueueStore } from './queue-store.js';
import { matchesSharedRequest } from './shared-design.js';
import {
  completedSharedEvidence,
  finishSharedSpec,
  sharedLandingEvidence
} from './shared-finish.js';
import { sharedPlacement } from './shared-placement.js';

function landingFixture() {
  const parent = 'a'.repeat(40);
  const landing = 'b'.repeat(40);
  const head_sha = 'c'.repeat(40);
  const tree = 'd'.repeat(40);
  const target_sha = 'e'.repeat(40);
  const work = 'target';
  const base = 'main';
  const bead_id = 'A-1';
  const script = {
    script: 'check',
    object_type: 'blob',
    mode: '100755',
    blob_sha: 'f'.repeat(40)
  };
  const match = {
    state: 'succeeded',
    repo_id: work,
    target_base: base,
    script_path: 'check',
    script_object_type: 'blob',
    script_mode: '100755',
    script_blob_sha: script.blob_sha
  };
  /** @type {any} */
  const input = {
    work,
    base,
    bead_id,
    landing,
    target_sha,
    head_sha,
    foreign: false,
    queue: {
      repo_operations: {
        green: {
          ...match,
          kind: 'verify',
          effective_base_sha: parent,
          target_tree: tree,
          verify_head_shas: [head_sha],
          subjects: [{ bead_id, merged_sha: head_sha }]
        },
        deployed: {
          ...match,
          kind: 'deploy',
          effective_base_sha: target_sha,
          target_sha,
          subjects: [{ bead_id, merged_sha: landing }]
        }
      }
    },
    gitRun: async (
      /** @type {string[]} */ args,
      /** @type {any} */ options
    ) => ({
      code: options.cwd === work ? 0 : 1,
      stdout: args[2] === landing + '^1' ? parent : tree
    }),
    resolveRepoOps: async (/** @type {any} */ pin) =>
      pin.repo === work
        ? {
            verify: pin.sha === parent ? script : null,
            deploy: pin.sha === target_sha ? script : null
          }
        : { ok: false },
    operations: {
      hasConfig: async () => ({ ok: true }),
      findExactDeployOperation: async () => ({ operation_id: 'deployed' }),
      deploymentEvidence: async () => ({
        state: 'succeeded',
        operation_id: 'deployed'
      })
    }
  };
  return input;
}

test('matches a pre-merge verification tree and the actual deployment target', async () => {
  const input = landingFixture();

  const proof = await sharedLandingEvidence(input);

  expect(proof).toEqual({
    landing: input.landing,
    verify: 'repo-op:green',
    deploy: 'repo-op:deployed'
  });
});

function skippedDeployment() {
  const input = landingFixture();
  input.pr_url = 'https://github.com/example/target/pull/14';
  const op = input.queue.repo_operations.deployed;
  op.state = 'failed';
  op.failure = { code: 'script_failed' };
  op.finished_at = 1;
  const pin = {
    stage: 'deploy',
    bead_id: input.bead_id,
    pr_url: input.pr_url,
    operation_id: 'deployed',
    target_base: input.base,
    base_sha: op.effective_base_sha,
    target_sha: input.target_sha,
    merge_sha: input.landing,
    head_sha: input.head_sha,
    at: 2
  };
  op.pr_skips = { [input.bead_id]: pin };
  const evidence = { state: 'failed', operation_id: 'deployed' };
  input.operations.deploymentEvidence = async () => evidence;
  return { input, op, pin, evidence };
}

test('records a PR deployment skip separately from a successful run', async () => {
  const { input, op } = skippedDeployment();

  const proof = await sharedLandingEvidence(input);

  expect(proof.deploy).toBe('pr-skip:deploy:deployed');
  expect(op.state).toBe('failed');
});

test.each([
  { pin: { stage: 'post_merge' } },
  { pin: { bead_id: 'A-2' } },
  { pin: { pr_url: 'https://github.com/example/target/pull/15' } },
  { pin: { operation_id: 'other' } },
  { pin: { target_base: 'other' } },
  { pin: { head_sha: '9'.repeat(40) } },
  { pin: { merge_sha: '9'.repeat(40) } },
  { pin: { target_sha: '9'.repeat(40) } },
  { pin: { base_sha: '9'.repeat(40) } },
  { pin: { at: undefined } },
  { input: { target_sha: undefined } },
  { op: { subjects: [] } },
  { op: { failure: { code: 'timeout' } } },
  { op: { recovery: { outcome_uncertain: true } } },
  { op: { superseded_by: 'replacement' } },
  { op: { source: 'manual' } }
])('rejects an invalid PR deployment skip %j', async (change) => {
  const { input, op, pin } = skippedDeployment();
  Object.assign(input, change.input);
  Object.assign(op, change.op);
  Object.assign(pin, change.pin);

  await expect(sharedLandingEvidence(input)).rejects.toThrow(
    'shared_spec_result'
  );
});

test.each(['green', 'deployed'])(
  'does not replace missing or failed %s evidence with a config path',
  async (key) => {
    const input = landingFixture();
    input.queue.repo_operations[key].state = 'failed';

    await expect(sharedLandingEvidence(input)).rejects.toThrow(
      'shared_spec_result'
    );
    delete input.queue.repo_operations[key];
    await expect(sharedLandingEvidence(input)).rejects.toThrow(
      'shared_spec_result'
    );
  }
);

test.each(['target_tree', 'script_blob_sha', 'effective_base_sha', 'repo_id'])(
  'rejects a reused verify with a different %s',
  async (key) => {
    const input = landingFixture();
    input.queue.repo_operations.green[key] = '9'.repeat(40);

    await expect(sharedLandingEvidence(input)).rejects.toThrow(
      'shared_spec_result'
    );
  }
);

test('honors an explicit skip and reads foreign declarations in the approved checkout', async () => {
  const input = landingFixture();
  input.queue.repo_operations = {};
  input.operations.hasConfig = async () => ({
    ok: true,
    verify_opted_out: true,
    deploy_opted_out: true
  });
  input.operations.findExactDeployOperation = async () => null;

  const skipped = await sharedLandingEvidence(input);

  expect(skipped.verify).toContain('worker-opt-out#verify');
  input.foreign = true;
  await expect(sharedLandingEvidence(input)).rejects.toThrow(
    'shared_spec_result'
  );
  input.resolveRepoOps = async (/** @type {any} */ pin) =>
    pin.repo === input.work ? { verify: null, deploy: null } : { ok: false };
  expect((await sharedLandingEvidence(input)).deploy).toContain(
    'deploy-absent'
  );
});

test('prevents a shared plan path from joining a legacy placement', () => {
  const rows = [1, 2, 3].map((n) => ({
    id: 'A-' + n,
    status: 'open',
    metadata: {
      route: n === 2 ? 'spec_backed' : 'full_plan',
      plan_path: 'docs/plan.md',
      plan_task_anchor: 'Phase ' + n,
      ...(n === 2 ? { shared_spec: { version: 1 } } : {})
    }
  }));

  const legacy = buildPlanGroupIndex(rows, () => []);

  expect([...legacy.keys()]).toEqual(['A-1', 'A-3']);
});

test('binds the session version and order to the exact member revisions', () => {
  const shared = {
    revision: 'a'.repeat(40),
    group: 'one',
    index: 1,
    work: 'a',
    scope: ['src/'],
    base_sha: 'b'.repeat(40),
    ready: true
  };
  const first = { ok: true, shared };
  const second = { ok: true, shared: { ...shared, index: 2 } };
  const request = { version: 1, revision: shared.revision };

  expect(matchesSharedRequest(request, [first, second])).toBe(true);
  expect(matchesSharedRequest({ ...request, version: '1' }, [first])).toBe(
    false
  );
  expect(matchesSharedRequest(request, [second, first])).toBe(false);
  expect(matchesSharedRequest(request, [first, { ok: true }])).toBe(false);
  expect(
    matchesSharedRequest(request, [
      first,
      { ok: true, shared: { ...second.shared, group: 'two' } }
    ])
  ).toBe(false);
});

test('reconciles lost placement responses after restart and preserves withdrawal on duplicate resume', async () => {
  const f = sharedFixture();
  let store = createQueueStore();
  const calls = /** @type {string[]} */ ([]);
  const request = {
    bead_id: f.ids[0],
    shared_spec_version: 1,
    shared_spec_revision: f.revision
  };
  /** @type {NonNullable<Parameters<typeof sharedPlacement>[2]>} */
  const options = {
    ...f.options,
    store,
    allowed: async () => true,
    latest: async (root) =>
      /** @type {any} */ ({
        id_index: new Map([
          [
            root === f.owner ? f.ids[0] : f.ids[1],
            f.rows[root === f.owner ? f.ids[0] : f.ids[1]]
          ]
        ])
      }),
    admit: async (root, id) => ({
      ok: true,
      issue: f.rows[id],
      shared: {
        group: 'g',
        index: f.ids.indexOf(id) + 1,
        revision: f.revision,
        work: root,
        scope: ['src/'],
        base_sha: f.sha,
        ready: root === f.owner
      }
    }),
    place: async (root, input) => {
      calls.push(root);
      if (root === f.client && calls.length === 2) {
        return {
          applied: false,
          conflict: false,
          reason: 'transient',
          queue: store.snapshot(root)
        };
      }
      const result = store.placeBundle(root, {
        ...input,
        authoring: input.authoring?.proof
      });
      if (root === f.owner) {
        throw new Error('lost response');
      }
      return {
        applied: result.ok,
        conflict: result.conflict,
        queue: result.queue
      };
    }
  };
  const preview = await sharedPlacement(
    f.owner,
    { ...request, shared_action: 'preview' },
    options
  );
  expect(preview.workspaces).toHaveLength(2);
  const choices = preview.workspaces.map((/** @type {any} */ row) => ({
    root_dir: row.root_dir,
    queue_revision: row.queue_revision,
    targets: row.targets.map((/** @type {any} */ target) => target.id),
    lane: 's1'
  }));
  const submission = {
    ...request,
    request_id: preview.request_id,
    choices,
    shared_action: 'apply'
  };
  await expect(
    sharedPlacement(
      f.owner,
      {
        ...submission,
        choices: [{ ...choices[0], targets: ['A-fake'] }, choices[1]]
      },
      options
    )
  ).rejects.toThrow('shared_spec_selection');
  const partial = await sharedPlacement(f.owner, submission, options);
  expect(
    partial.workspaces.map((/** @type {any} */ batch) => batch.state)
  ).toEqual(['unknown', 'pending']);
  store = createQueueStore();
  options.store = store;

  const resumed = await sharedPlacement(
    f.owner,
    { ...submission, shared_action: 'resume' },
    options
  );
  expect(
    resumed.workspaces.map((/** @type {any} */ batch) => batch.state)
  ).toEqual(['placed', 'placed']);
  store.remove(f.owner, {
    bead_id: f.ids[0],
    expected_revision: store.snapshot(f.owner).revision
  });
  const withdrawn = await sharedPlacement(
    f.owner,
    { ...submission, shared_action: 'resume' },
    options
  );

  expect(withdrawn.workspaces[0]).toMatchObject({
    state: 'excluded',
    reason: 'shared_spec_withdrawn',
    attempts: 1
  });
  expect(store.snapshot(f.owner).serial_lanes[0].entries).toHaveLength(0);
  expect(
    store.snapshot(f.client).serial_lanes[0].entries.map((row) => row.bead_id)
  ).toEqual([f.ids[1]]);
  expect(calls).toEqual([f.owner, f.client, f.client]);
}, 30000);

test('places the original selection once for stale review even across a second publication', async () => {
  const f = sharedFixture();
  const change = publishComparison(f);
  change.record('client');
  const request = {
    bead_id: f.ids[1],
    shared_spec_version: 1,
    shared_spec_revision: f.revision
  };
  const store = createQueueStore();
  /** @type {NonNullable<Parameters<typeof sharedPlacement>[2]>} */
  const options = {
    ...f.options,
    store,
    allowed: async () => true,
    latest: async () =>
      /** @type {any} */ ({ id_index: new Map(Object.entries(f.rows)) }),
    admit: async (root, id) => ({
      ok: true,
      issue: f.rows[id],
      shared: {
        group: 'g',
        index: 2,
        revision: f.revision,
        work: root,
        scope: ['src/'],
        base_sha: f.sha,
        ready: false
      }
    }),
    place: async (root, input) => {
      const result = store.placeBundle(root, {
        ...input,
        authoring: input.authoring?.proof
      });
      return {
        applied: result.ok,
        conflict: result.conflict,
        queue: result.queue
      };
    }
  };
  const preview = await sharedPlacement(
    f.client,
    { ...request, shared_action: 'preview' },
    options
  );
  expect(preview.workspaces).toMatchObject([
    { root_dir: f.owner },
    { root_dir: f.client }
  ]);
  expect(preview.excluded).toEqual([]);
  const submission = {
    ...request,
    request_id: preview.request_id,
    choices: [
      {
        root_dir: f.owner,
        queue_revision: preview.workspaces[0].queue_revision,
        targets: [f.ids[0]],
        lane: 's1'
      },
      {
        root_dir: f.client,
        queue_revision: preview.workspaces[1].queue_revision,
        targets: [f.ids[1]],
        lane: 's1'
      }
    ]
  };
  const second = publishComparison(f, { parent: change.tip, title: 'Next' });

  const held = await sharedPlacement(
    f.client,
    { ...submission, shared_action: 'apply' },
    options
  );
  second.record('client');
  const resumed = await sharedPlacement(
    f.client,
    { ...submission, shared_action: 'resume' },
    options
  );

  expect(held.workspaces[1]).toMatchObject({ state: 'placed', attempts: 1 });
  expect(resumed.workspaces[0]).toMatchObject({ state: 'placed', attempts: 1 });
  expect(store.snapshot(f.client).serial_lanes[0].entries).toMatchObject([
    { bead_id: f.ids[1] }
  ]);
}, 20000);

test('keeps old results and accepts the new approval once each task has its own comparison', async () => {
  const f = sharedFixture();
  const owner = completeProvider(f);
  const client = f.rows[f.ids[1]];
  client.status = 'closed';
  const change = publishComparison(f, { approve: true });
  change.record('client');
  const writes = /** @type {string[]} */ ([]);
  const finish = () =>
    finishSharedSpec(
      f.client,
      client,
      {
        landing: f.members.client.base_sha,
        verify: 'tests',
        deploy: 'installed'
      },
      {
        ...f.options,
        write: async (_root, id, key, value) => {
          writes.push(key);
          f.rows[id].metadata[key] = structuredClone(value);
        }
      }
    );

  expect(await finish()).toBe(false);
  expect(client.metadata.shared_result.revision).toBe(f.revision);
  expect(writes).toEqual(['shared_result']);
  change.record('provider');
  owner.metadata.shared_result.revision = change.tip;
  await expect(finish()).rejects.toThrow('shared_spec_changed');
  owner.metadata.shared_result.revision = f.revision;
  expect(await finish()).toBe(true);
  expect(await finish()).toBe(true);

  expect(writes).toEqual(['shared_result', 'shared_registration']);
  expect(
    owner.metadata.shared_registration.acceptance[change.tip]
  ).toMatchObject({
    provider: { result: { revision: f.revision } },
    client: { result: { revision: f.revision } }
  });
}, 30000);

test('records acceptance exactly once on an already closed owner across competing closures', async () => {
  const f = sharedFixture();
  const [a, b] = f.ids;
  f.rows[a].status = 'closed';
  const writes = /** @type {string[]} */ ([]);
  /** @type {NonNullable<Parameters<typeof finishSharedSpec>[3]>} */
  const options = {
    ...f.options,
    write: async (root, id, key, value) => {
      if (root !== f.owner && id === a) {
        throw new Error('wrong owner');
      }
      writes.push(key);
      f.rows[id].metadata[key] = structuredClone(value);
    }
  };
  const first = {
    landing: f.members.provider.base_sha,
    verify: 'verify-a',
    deploy: 'deploy-a'
  };
  const last = {
    landing: f.members.client.base_sha,
    verify: 'verify-b',
    deploy: 'deploy-b'
  };
  expect(await finishSharedSpec(f.owner, f.rows[a], first, options)).toBe(
    false
  );
  f.rows[b].status = 'closed';

  const outcomes = await Promise.all([
    finishSharedSpec(f.client, f.rows[b], last, options),
    finishSharedSpec(f.owner, f.rows[a], first, options)
  ]);

  expect(outcomes).toContain(true);
  expect(writes).toEqual([
    'shared_result',
    'shared_result',
    'shared_registration'
  ]);
  expect(
    f.rows[a].metadata.shared_registration.acceptance[f.revision].client.id
  ).toBe(b);
  expect(f.rows[a].status).toBe('closed');
}, 30000);

test.each([
  { verified: false, verify: 'failed' },
  { verified: true, verify: 'different', review: 'codex@' + 'b'.repeat(40) },
  { deployed: false, deploy: 'failed' }
])(
  'preserves a conflicting result instead of certifying it (%o)',
  async (previous) => {
    const f = sharedFixture();
    const row = f.rows[f.ids[0]];
    row.status = 'closed';
    row.metadata.shared_result = { ...previous, revision: f.revision };
    const writes = /** @type {string[]} */ ([]);

    await expect(
      finishSharedSpec(
        f.owner,
        row,
        {
          landing: f.members.provider.base_sha,
          verify: 'success',
          deploy: 'success'
        },
        {
          ...f.options,
          write: async (_root, id, key, value) => {
            writes.push(key);
            f.rows[id].metadata[key] = value;
          }
        }
      )
    ).rejects.toThrow('shared_spec_result');

    expect(writes).toEqual([]);
  }
);

test('excludes a held issue and does not adopt an unrelated placement after timeout', async () => {
  const f = sharedFixture();
  const store = createQueueStore();
  const request = {
    bead_id: f.ids[0],
    shared_spec_version: 1,
    shared_spec_revision: f.revision
  };
  const writes = /** @type {string[]} */ ([]);
  /** @type {NonNullable<Parameters<typeof sharedPlacement>[2]>} */
  const options = {
    ...f.options,
    store,
    allowed: async () => true,
    latest: async () =>
      /** @type {any} */ ({ id_index: new Map(Object.entries(f.rows)) }),
    admit: async (root, id) => ({
      ok: true,
      issue: f.rows[id],
      shared: {
        group: 'g',
        index: 1,
        revision: f.revision,
        work: root,
        scope: ['src/'],
        base_sha: f.sha,
        ready: true
      }
    }),
    place: async (root) => {
      writes.push(root);
      throw new Error('timeout');
    }
  };
  const preview = await sharedPlacement(
    f.owner,
    { ...request, shared_action: 'preview' },
    options
  );
  const choices = preview.workspaces.map((/** @type {any} */ batch) => ({
    root_dir: batch.root_dir,
    queue_revision: batch.queue_revision,
    targets: batch.targets.map((/** @type {any} */ row) => row.id),
    lane: 's1'
  }));
  const submission = { ...request, request_id: preview.request_id, choices };
  f.rows[f.ids[1]].metadata.awaiting_user = 'paused';
  const first = await sharedPlacement(
    f.owner,
    { ...submission, shared_action: 'apply' },
    options
  );
  store.place(f.owner, {
    bead_id: f.ids[0],
    expected_revision: store.snapshot(f.owner).revision,
    lane: 's1'
  });

  const resumed = await sharedPlacement(
    f.owner,
    { ...submission, shared_action: 'resume' },
    options
  );

  expect(first.excluded).toContainEqual(
    expect.objectContaining({ id: f.ids[1], reason: 'shared_spec_held' })
  );
  expect(first.workspaces[1]).toMatchObject({
    state: 'excluded',
    reason: 'shared_spec_held'
  });
  expect(resumed.workspaces[0]).toMatchObject({
    state: 'excluded',
    reason: 'shared_spec_occupied',
    attempts: 1
  });
  expect(writes).toEqual([f.owner]);
}, 20000);

test('accepts the completed session landing without rewriting its evidence', async () => {
  const f = sharedFixture();
  const row = f.rows[f.ids[0]];
  row.status = 'closed';
  const landing = f.members.provider.base_sha;
  row.metadata.shared_result = {
    revision: f.revision,
    landing,
    verified: true,
    deployed: true,
    verify: 'session:tsc+lint+build+test@4133db33',
    deploy: 'session:run-repo-ops-deploy@' + landing
  };
  const writes = /** @type {string[]} */ ([]);

  await finishSharedSpec(
    f.owner,
    row,
    { landing, verify: 'repo-op:dbf0974c', deploy: 'repo-op:292c29fd' },
    {
      ...f.options,
      write: async (_root, _id, key) => {
        writes.push(key);
      }
    }
  );

  expect(writes).not.toContain('shared_result');
}, 30000);

test('adopts the completed session landing when Worker evidence is missing', () => {
  const landing = 'a'.repeat(40);
  const metadata = {
    shared_result: {
      revision: 'b'.repeat(40),
      landing,
      verified: true,
      deployed: true,
      verify: 'repo-op:08901f61',
      deploy: 'session:run-repo-ops-deploy@' + landing
    }
  };

  const evidence = completedSharedEvidence(metadata, landing);

  expect(evidence).toEqual({
    landing,
    verify: 'repo-op:08901f61',
    deploy: 'session:run-repo-ops-deploy@' + landing
  });
});

test('refuses a completed record for another landing', () => {
  const metadata = {
    shared_result: {
      revision: 'b'.repeat(40),
      landing: 'c'.repeat(40),
      verified: true,
      deployed: true,
      verify: 'repo-op:08901f61',
      deploy: 'repo-op:292c29fd'
    }
  };

  const evidence = completedSharedEvidence(metadata, 'a'.repeat(40));

  expect(evidence).toBeNull();
});

test('refuses an unfinished record for the same landing', () => {
  const landing = 'a'.repeat(40);
  const metadata = {
    shared_result: {
      revision: 'b'.repeat(40),
      landing,
      verified: true,
      deployed: false,
      verify: 'repo-op:08901f61',
      deploy: 'repo-op:292c29fd'
    }
  };

  const evidence = completedSharedEvidence(metadata, landing);

  expect(evidence).toBeNull();
});
