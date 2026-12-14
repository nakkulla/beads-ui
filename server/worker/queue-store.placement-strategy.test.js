import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createQueueStore } from './queue-store.js';

/** @type {string} */
let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-strategy-'));
});
afterEach(() => removeTempDir(dir));

function openStore() {
  return createQueueStore({
    filePathFor: (id) => path.join(dir, id + '.json')
  });
}

test('persists only the chosen repository strategy and revision across restart', () => {
  const store = openStore();
  const before = store.snapshot('first');

  store.setPlacementStrategy('first', {
    expected_revision: before.revision,
    placement_strategy: 'conservative'
  });
  const next = openStore();

  expect(next.snapshot('first')).toEqual({
    ...before,
    revision: before.revision + 1,
    placement_strategy: 'conservative'
  });
  expect(next.snapshot('second').placement_strategy).toBe('aggressive');
});

test('rejects a stale placement after saving only the strategy', () => {
  const store = openStore();
  const before = store.snapshot('repo');
  store.setPlacementStrategy('repo', {
    expected_revision: before.revision,
    placement_strategy: 'conservative'
  });

  const stale = store.place('repo', {
    expected_revision: before.revision,
    bead_id: 'A'
  });

  expect(stale).toMatchObject({
    ok: false,
    conflict: true,
    queue: { queue: [], placement_strategy: 'conservative' }
  });
});

test('keeps the first successful placement and its strategy if the next bundle fails', () => {
  const store = openStore();
  const first = store.place('repo', {
    bead_id: 'A',
    index: 0,
    expected_revision: 0,
    append_only: true,
    placement_strategy: 'conservative'
  });

  const failed = store.placeBundle('repo', {
    lane: 's1',
    binds: [],
    steps: [],
    expected_revision: first.queue.revision,
    append_only: true,
    placement_strategy: 'aggressive'
  });
  const manual = store.place('repo', {
    bead_id: 'B',
    expected_revision: first.queue.revision
  });

  expect(first.ok).toBe(true);
  expect(failed.ok).toBe(false);
  expect(manual.queue).toMatchObject({
    placement_strategy: 'conservative',
    queue: [{ bead_id: 'A' }, { bead_id: 'B' }]
  });
});
