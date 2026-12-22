import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  completeProvider,
  publishComparison
} from '../../test/shared-comparison.js';
import { publish, sharedFixture } from '../../test/shared-group.js';
import * as snapshots from '../workspace-snapshot-runtime.js';
import { validateAdmission } from './admission.js';
import * as visibility from './foreign-blocker-status.js';
import { reviewReceiptState } from './merge-gate.js';
import { createQueueStore } from './queue-store.js';
import { sharedPlacement } from './shared-placement.js';
import { documentReader } from './shared-repository.js';
import { refreshColdPeers, sharedSnapshot } from './shared-snapshot.js';
import { readSharedGroup, resolveSharedSpec } from './shared-spec.js';
import { specAuthoringState } from './spec-authoring.js';

test('shares concurrent document reads only within a pinned revision', async () => {
  const f = sharedFixture();
  const tip = publish(f.source, 'new', f.sha);
  const read = documentReader({ root: f.source, tip });

  const first = read(tip, 'docs/spec.md');
  const second = read(tip, 'docs/spec.md');
  const old = await read(f.sha, 'docs/spec.md');

  expect(second).toBe(first);
  expect(await first).toBe('new');
  expect(old).toBe(f.spec);
});

test('isolates snapshot documents by repository, commit and path and retries a missing object', async () => {
  const f = sharedFixture(true);
  const read = documentReader({ root: f.source, tip: f.revision }, true);
  const other = documentReader({ root: f.client, tip: f.revision }, true);
  const file = 'docs/spec.md';

  expect(await read(f.revision, file)).toBe(f.spec);
  expect(await read(f.revision, 'docs/plan.md')).toBe(f.plan);
  await expect(other(f.revision, file)).rejects.toThrow(
    'shared_spec_unavailable'
  );
  const parent = publish(f.client, f.spec);
  publish(f.client, f.spec, parent, f.plan);
  expect(await other(f.revision, file)).toBe(f.spec);
  const tip = publish(f.source, 'replacement');
  const moved = documentReader({ root: f.source, tip }, true);
  expect(await moved(tip, file)).toBe('replacement');
  await expect(moved(f.revision, file)).rejects.toThrow(
    'shared_spec_unavailable'
  );
});

test('rereads oversized documents and execution inputs from Git', async () => {
  const f = sharedFixture();
  const large = 'x'.repeat(128 * 1024 + 1);
  const tip = publish(f.source, large, f.sha);
  const source = { root: f.source, tip };
  const file = 'docs/spec.md';
  const trace = path.join(f.dir, 'git.trace');
  vi.stubEnv('GIT_TRACE', trace);
  const first = documentReader(source, true);
  await first(tip, file);
  await first(f.sha, file);
  fs.writeFileSync(trace, '');

  const oversized = await documentReader(source, true)(tip, file);
  const execution = await documentReader(source)(f.sha, file);

  expect(oversized.length).toBe(large.length);
  expect(execution).toBe(f.spec);
  const calls = fs.readFileSync(trace, 'utf8');
  expect(calls).toContain('cat-file blob ' + tip + ':' + file);
  expect(calls).toContain('cat-file blob ' + f.sha + ':' + file);
});

function nativeFixture() {
  const f = sharedFixture(true);
  const owner = f.rows[f.ids[0]];
  const client = f.rows[f.ids[1]];
  const ledger = owner.metadata.shared_registration;
  const item = ledger.reservations.client;
  const member = f.members.client;
  const marker = 'a'.repeat(32);
  delete f.rows[client.id];
  client.id = 'B-82t';
  f.rows[client.id] = client;
  f.ids[1] = client.id;
  member.id = client.id;
  client.metadata.shared_spec.marker = marker;
  Object.assign(item, {
    mode: 'native',
    id: client.id,
    marker,
    prepared: null,
    identity: {
      owner: 'owner',
      origin: owner.id,
      name: 'client',
      repo: member.repo,
      owner_root: f.owner,
      target_root: f.client,
      source_root: f.source,
      source_repo: member.source_repo,
      source_base: 'main',
      spec_id: client.spec_id
    },
    sent: [
      { token: 'b'.repeat(32), pid: 12, host: 'test', started: 'Mon Dec 14' }
    ]
  });
  ledger.attempts['issue:' + item.stable] = 1;
  return { f, owner, client, item, ledger };
}

test.each([true, false])(
  'shares registration in both entry orders (native first %s)',
  async (native_first) => {
    const { f, owner, client } = nativeFixture();
    const first = native_first ? client : owner;
    const group = await readSharedGroup(first, f.options);

    const provider = await group.check(f.owner, owner, true);
    const consumer = await group.check(f.client, client, true);

    expect(provider.ready).toBe(true);
    expect(consumer).toMatchObject({
      id: client.id,
      ready: false,
      group: provider.group
    });
  }
);

test('previews both targets from a native member without placing them', async () => {
  const { f, client } = nativeFixture();
  const group = await readSharedGroup(client, f.options);

  const preview = await sharedPlacement(
    f.client,
    {
      bead_id: client.id,
      shared_action: 'preview',
      shared_spec_version: 1,
      shared_spec_revision: f.revision
    },
    {
      ...f.options,
      store: createQueueStore(),
      allowed: async () => true,
      latest: async () =>
        /** @type {any} */ ({ id_index: new Map(Object.entries(f.rows)) }),
      admit: async (root, id) => ({
        ok: true,
        issue: f.rows[id],
        shared: await group.check(root, f.rows[id], true)
      })
    }
  );

  expect(preview.excluded).toEqual([]);
  expect(preview.workspaces).toMatchObject([
    { targets: [{ id: f.ids[0] }] },
    { targets: [{ id: client.id, needs: [f.ids[0]] }] }
  ]);
});

/** @param {ReturnType<typeof nativeFixture>} fixture */
async function projectCards({ f, owner }) {
  const peers = new Map(
    [f.owner, f.client].map((root, i) => {
      const row = f.rows[f.ids[i]];
      return [
        root,
        /** @type {any} */ ({
          all: [row],
          id_index: new Map([[row.id, row]]),
          blocks_out: new Map([[row.id, i ? [owner.id] : []]])
        })
      ];
    })
  );
  vi.spyOn(visibility, 'visibleWorkspaceRoots').mockReturnValue([
    f.owner,
    f.client,
    f.source
  ]);
  vi.spyOn(snapshots, 'peekWorkspaceSnapshot').mockImplementation((root) =>
    peers.get(root || '')
  );
  try {
    for (const [root, snapshot] of peers) {
      await sharedSnapshot(root, snapshot);
    }
  } finally {
    vi.restoreAllMocks();
  }
}

test('projects the native member and its dependency on both workspace cards', async () => {
  const fixture = nativeFixture();
  const { owner, client } = fixture;

  await projectCards(fixture);

  for (const row of [owner, client]) {
    expect(row.shared_error).toBeUndefined();
    expect(row.shared_group.members).toMatchObject([
      { id: owner.id, reason: '' },
      { id: client.id, reason: '', blocked_by: [owner.id] }
    ]);
  }
});

test('reuses verified Git documents across card projections without caching approvals', async () => {
  const fixture = nativeFixture();
  const { f, owner, client } = fixture;
  const trace = path.join(f.dir, 'git.trace');
  vi.stubEnv('GIT_TRACE', trace);
  const commands = () =>
    fs.readFileSync(trace, 'utf8').match(/built-in: git /gu) || [];
  await projectCards(fixture);
  const first = structuredClone(owner.shared_group);
  const cold = commands().length;
  fs.writeFileSync(trace, '');

  await projectCards(fixture);

  expect(owner.shared_group).toEqual(first);
  expect(commands().length).toBeGreaterThan(0);
  expect(commands().length).toBeLessThan(cold);
  client.metadata.awaiting_user = 'paused';
  await projectCards(fixture);
  expect(owner.shared_group.members[1].reason).toBe('awaiting_user');
  delete owner.metadata.plan_approval;
  await projectCards(fixture);
  expect(owner.shared_error).toBe('shared_spec_plan');
});

test('keeps an uncompared task available for self-review without granting group acceptance', async () => {
  const fixture = nativeFixture();
  const { f, owner, client } = fixture;
  const change = publishComparison(f);
  change.record('client');

  await projectCards(fixture);

  for (const row of [owner, client]) {
    expect(row.shared_group.members).toMatchObject([
      { id: owner.id, reason: '', accepted: false },
      { id: client.id, reason: '', revision: f.revision }
    ]);
  }
});

test('checks every edit, provider and approval even when a later commit keeps the same documents', async () => {
  const f = sharedFixture();
  const owner = completeProvider(f);
  const change = publishComparison(f);
  const record = change.record('client');
  publish(f.source, change.spec, change.tip);
  const resume = () =>
    resolveSharedSpec(f.client, f.rows[f.ids[1]], true, f.options);

  expect(await resume()).toMatchObject({
    ready: true,
    revision: f.revision,
    spec: change.spec
  });
  for (const changes of [
    record.changes.slice(1),
    [record.changes[0], record.changes[0]],
    [{ ...record.changes[0], sha256: '0'.repeat(64) }, record.changes[1]]
  ]) {
    change.ledger.comparisons = [{ ...record, changes }];
    expect(await resume()).toMatchObject({ action: 'rereview', ready: false });
  }
  for (const patch of [
    { verdict: 'affected' },
    { tasks: ['missing'] },
    { tasks: ['client', 'client'] },
    { common: '  ' },
    { providers: {} }
  ]) {
    const copy = structuredClone(record);
    Object.assign(copy.changes[1].judgment, patch);
    change.ledger.comparisons = [copy];
    expect(await resume()).toMatchObject({ action: 'rereview', ready: false });
  }
  change.ledger.comparisons = [record];
  owner.metadata.workflow_mode = 'fast_track';
  expect((await resume()).ready).toBe(true);
}, 30000);

test('reads a restored execution mode without invalidating the original approval', async () => {
  const f = sharedFixture(true);
  const row = f.rows[f.ids[0]];
  const entry = structuredClone(row);
  entry.metadata.workflow_mode = 'fast_track';
  const group = await readSharedGroup(entry, f.options);

  const checked = await group.check(f.owner, entry, true);

  expect(checked.ready).toBe(true);
});

test('blocks a substituted target even for stale self-review', async () => {
  const f = sharedFixture();
  publish(
    f.source,
    f.spec.replace('example.invalid/a.git', 'example.invalid/other.git'),
    f.sha
  );

  const review = resolveSharedSpec(f.owner, f.rows[f.ids[0]], true, f.options);

  await expect(review).rejects.toThrow('shared_spec_location');
});

test('recollects the published source when the branch advances during the member check', async () => {
  const f = sharedFixture();
  let reads = 0;
  const options = {
    ...f.options,
    read: async (/** @type {string} */ root, /** @type {string} */ id) => {
      if (++reads === 2) {
        publishComparison(f);
      }
      return f.options.read(root, id);
    }
  };

  const result = await resolveSharedSpec(
    f.owner,
    f.rows[f.ids[0]],
    true,
    options
  );

  expect(result).toMatchObject({ action: 'rereview', ready: false });
});

test('requires a completed registered provider even with a valid consumer comparison', async () => {
  const f = sharedFixture();
  const owner = completeProvider(f);
  publishComparison(f).record('client');
  const resume = () =>
    resolveSharedSpec(f.client, f.rows[f.ids[1]], true, f.options);

  expect((await resume()).ready).toBe(true);
  owner.status = 'resolved';
  expect((await resume()).ready).toBe(false);
  owner.status = 'closed';
  owner.close_reason = 'cancelled';
  await expect(resume()).rejects.toThrow('shared_spec_changed');
  delete owner.close_reason;
  owner.metadata.shared_result.deployed = false;
  await expect(resume()).rejects.toThrow('shared_spec_changed');
  delete owner.metadata.shared_result;
  await expect(resume()).rejects.toThrow('shared_spec_changed');
}, 15000);

test('keeps a mismatched native marker off both cards', async () => {
  const fixture = nativeFixture();
  fixture.client.metadata.shared_spec.marker = 'c'.repeat(32);

  await projectCards(fixture);

  expect(fixture.owner.shared_group.members[1].reason).toBe(
    'shared_spec_invalid'
  );
  expect(
    fixture.client.shared_error || fixture.client.shared_group.reason
  ).toBe('shared_spec_invalid');
});

test.each(['readback', 'input', 'entry'])(
  'rechecks the native marker on the %s',
  async (side) => {
    const { f, client } = nativeFixture();
    const subject = globalThis.structuredClone(client);
    const entry = globalThis.structuredClone(client);
    if (side === 'readback') {
      delete client.metadata.shared_spec.marker;
    } else if (side === 'entry') {
      entry.metadata.shared_spec.marker = 'e'.repeat(32);
    } else {
      subject.metadata.shared_spec.marker = 'd'.repeat(32);
    }
    const group = await readSharedGroup(entry, f.options);

    const result = group.check(f.client, subject, true);

    await expect(result).rejects.toThrow('shared_spec_invalid');
  }
);

test('rechecks native dispatch evidence before merging an unchanged head', async () => {
  const { f, client, owner, item } = nativeFixture();
  owner.status = 'closed';
  const head = 'd'.repeat(40);
  client.metadata.impl_review = 'codex@' + head;
  const review = () =>
    reviewReceiptState(client, head, undefined, f.client, (root, row) =>
      resolveSharedSpec(root, row, false, f.options)
    );

  const before = await review();
  item.sent[0].token = 'invalid';
  const after = await review();

  expect([before, after]).toEqual(['current', 'shared_spec_unavailable']);
});

test('rejects a native marker copied onto the original', async () => {
  const { f, owner, item } = nativeFixture();
  owner.metadata.shared_spec.marker = item.marker;

  const result = resolveSharedSpec(f.owner, owner, true, f.options);

  await expect(result).rejects.toThrow('shared_spec_invalid');
});

test.each(['adopt', 'create'])(
  'rejects a native marker on a %s reservation',
  async (mode) => {
    const f = sharedFixture();
    const client = f.rows[f.ids[1]];
    f.rows[f.ids[0]].metadata.shared_registration.reservations.client.mode =
      mode;
    client.metadata.shared_spec.marker = 'a'.repeat(32);

    const result = resolveSharedSpec(f.client, client, true, f.options);

    await expect(result).rejects.toThrow('shared_spec_invalid');
  }
);

/** @type {Array<[string, (fixture: ReturnType<typeof nativeFixture>) => void]>} */
const broken_reservations = [
  [
    'unconfirmed binding',
    ({ item }) => {
      item.bound = false;
    }
  ],
  [
    'wrong issue',
    ({ item }) => {
      item.id = 'B-other';
    }
  ],
  [
    'wrong stable key',
    ({ item }) => {
      item.stable = item.id;
    }
  ],
  [
    'unexpected field',
    ({ item }) => {
      item.extra = true;
    }
  ],
  [
    'wrong owner',
    ({ item }) => {
      item.identity.owner_root = item.identity.target_root;
    }
  ],
  [
    'wrong target',
    ({ item }) => {
      item.identity.target_root = item.identity.owner_root;
    }
  ],
  [
    'wrong source',
    ({ item }) => {
      item.identity.source_base = 'next';
    }
  ],
  [
    'pending dispatch',
    ({ item }) => {
      item.prepared = item.sent[0];
    }
  ],
  [
    'no dispatch',
    ({ item, ledger }) => {
      item.sent = [];
      ledger.attempts = {};
    }
  ],
  [
    'missing attempt count',
    ({ ledger }) => {
      ledger.attempts = {};
    }
  ],
  [
    'invalid process',
    ({ item }) => {
      item.sent[0].pid = 2 ** 31;
    }
  ],
  [
    'duplicate token',
    ({ item, ledger }) => {
      item.sent.push(item.sent[0]);
      ledger.attempts['issue:' + item.stable] = 2;
    }
  ],
  [
    'exhausted budget',
    ({ item, ledger }) => {
      item.sent = ['b', 'c', 'd'].map((token) => ({
        ...item.sent[0],
        token: token.repeat(32)
      }));
      ledger.attempts['issue:' + item.stable] = 3;
    }
  ],
  ...['id', 'marker', 'stable'].map(
    (key) =>
      /** @type {[string, (fixture: ReturnType<typeof nativeFixture>) => void]} */ ([
        'duplicate ' + key,
        ({ ledger, item }) => {
          ledger.reservations.old = { [key]: item[key] };
        }
      ])
  )
];

test.each(broken_reservations)(
  'refuses native evidence with %s',
  async (_label, breakEvidence) => {
    const fixture = nativeFixture();
    const { f, client } = fixture;
    breakEvidence(fixture);

    const result = resolveSharedSpec(f.client, client, true, f.options);

    await expect(result).rejects.toThrow('shared_spec_unregistered');
  }
);

test('reprojects a cold owner once when the requesting snapshot is still current', async () => {
  const snapshot = /** @type {any} */ ({ generation: 1 });
  const calls = /** @type {string[]} */ ([]);
  const published = /** @type {string[]} */ ([]);
  const peers = new Map([['app', snapshot]]);

  await refreshColdPeers('app', snapshot, new Set(['owner']), {
    peek: (key) => peers.get(key || '') || null,
    request: async (key) => {
      calls.push(key || '');
      const next = /** @type {any} */ ({ generation: 2 });
      peers.set(key || '', next);
      return { ok: true, stale: false, fresh: true, snapshot: next };
    },
    publish: async (key) => {
      published.push(key);
    }
  });

  expect(calls).toEqual(['owner', 'app']);
  expect(published).toEqual(['app']);
});

test('keeps unreadable shared references out of automatic design authoring', () => {
  const issue = {
    id: 'A-1',
    status: 'open',
    metadata: {
      route: 'spec_backed',
      shared_spec: { version: 1, owner: 'a', origin: 'A-1', task: 'a' }
    }
  };

  const state = specAuthoringState(
    /** @type {any} */ ({
      issue,
      queue: {},
      root: 'a',
      blocks: true,
      ready: true
    })
  );

  expect(state).toBeNull();
});

test('reads the approved unregistered Git blob through an alias and ignores the work tree', async () => {
  const f = sharedFixture();
  fs.symlinkSync(f.source, path.join(f.dir, 'alias'));
  f.rows[f.ids[0]].metadata.shared_source.workspace = 'alias';
  fs.mkdirSync(path.join(f.source, 'docs'));
  fs.writeFileSync(path.join(f.source, 'docs/spec.md'), 'draft');

  const checked = await resolveSharedSpec(
    f.client,
    f.rows[f.ids[1]],
    true,
    f.options
  );

  expect(checked).toMatchObject({
    spec: f.spec,
    plan: null,
    work: f.client,
    base_sha: f.members.client.base_sha,
    ready: false
  });
});

test('rejects copied authority and a missing dependency even with a matching local path', async () => {
  const f = sharedFixture();
  const row = f.rows[f.ids[1]];
  row.metadata.spec_review = 'codex@' + f.sha;

  await expect(
    resolveSharedSpec(f.client, row, true, f.options)
  ).rejects.toThrow('shared_spec_invalid');
  delete row.metadata.spec_review;
  row.dependencies = [];
  await expect(
    resolveSharedSpec(f.client, row, true, f.options)
  ).rejects.toThrow('shared_spec_edge');
});

test('requires the reviewed plan and its exact approval on planned work', async () => {
  const f = sharedFixture(true);
  const row = f.rows[f.ids[0]];

  const checked = await resolveSharedSpec(f.owner, row, true, f.options);

  expect(checked.plan).toBe(f.plan);
  row.metadata.plan_approval = 'user@' + f.sha;
  await expect(
    resolveSharedSpec(f.owner, row, true, f.options)
  ).rejects.toThrow('shared_spec_plan');
  row.metadata.plan_approval = 'user@' + f.revision;
  publish(f.source, f.spec, f.revision);
  await expect(
    resolveSharedSpec(f.owner, row, true, f.options)
  ).rejects.toThrow('shared_spec_unavailable');
});

test('denies a moved source pin and a root outside configured search paths', async () => {
  const f = sharedFixture();
  const row = f.rows[f.ids[0]];
  row.metadata.shared_source.repo = f.members.provider.repo;

  await expect(
    resolveSharedSpec(f.owner, row, true, f.options)
  ).rejects.toThrow('shared_spec_location');
  await expect(
    resolveSharedSpec(f.owner, row, true, { ...f.options, roots: [] })
  ).rejects.toThrow('shared_spec_location');
});

test('probes changes from the work anchor without requiring the shared document in the work tree', async () => {
  const anchor = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const delta = 'c'.repeat(40);
  const input = {
    repo: 'app',
    base: head,
    bead: {
      route: 'spec_backed',
      spec_id: 'docs/shared.md',
      shared_spec: { version: 1 }
    },
    shared: {
      revision: anchor,
      base_sha: anchor,
      scope: ['src/'],
      work: 'app',
      group: 'origin',
      index: 1,
      ready: true
    },
    /** @param {string[]} args */
    gitRun: async (args) => ({
      code: args.includes('cat-file') ? 1 : 0,
      stderr: '',
      stdout:
        args.includes(anchor + '..' + head) && args.includes('src/')
          ? delta + '\nsrc/app.js\n'
          : ''
    })
  };

  const result = await validateAdmission(input);

  expect(result).toMatchObject({
    ok: true,
    stale: { receipt_sha: anchor, changed_paths: ['src/app.js'] }
  });
});
