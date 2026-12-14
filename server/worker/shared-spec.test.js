import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { publish, sharedFixture } from './__fixtures__/shared-group.js';
import { validateAdmission } from './admission.js';
import { refreshColdPeers } from './shared-snapshot.js';
import { resolveSharedSpec } from './shared-spec.js';
import { specAuthoringState } from './spec-authoring.js';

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
