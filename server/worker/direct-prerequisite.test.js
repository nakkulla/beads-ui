import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished, test } from 'vitest';
import {
  deliveryUpdate,
  directConditions,
  readDirectLedger
} from './direct-prerequisite.js';

const needs = [
  { bead_id: 'A-1', root_dir: '/one', effect: 'closed' },
  { bead_id: 'B-2', root_dir: '/two', effect: 'deployed' }
];
const edges = needs.map(({ bead_id }) => ({
  id: bead_id,
  dependency_type: 'blocks'
}));

test.each([
  'open',
  'resolved',
  'cancelled',
  'refuted: failed',
  'no-delta: valid'
])(
  'W2 waits for both owner repositories when a prerequisite reports %s',
  async (reason) => {
    const facts = async (/** @type {string} */ id) =>
      id === 'A-1'
        ? { owner_root: '/one', status: 'closed' }
        : {
            owner_root: '/two',
            status: ['open', 'resolved'].includes(reason) ? reason : 'closed',
            close_reason: reason
          };

    const result = await directConditions(
      'A-root',
      needs,
      edges,
      edges,
      facts,
      async () => null
    );

    expect(result.reasons.map((item) => item.bead_id)).toEqual(['B-2']);
  }
);

test('W2 requires a newly added foreign dependency even when the originals deployed', async () => {
  const all = [...edges, { id: 'C-3', dependency_type: 'blocks' }];
  const facts = async (/** @type {string} */ id) => ({
    owner_root: id === 'A-1' ? '/one' : '/two',
    status: id === 'C-3' ? 'open' : 'closed'
  });

  const result = await directConditions(
    'A-root',
    needs,
    all,
    all,
    facts,
    async () => null
  );

  expect(result.reasons).toEqual([{ bead_id: 'C-3', code: 'not_closed' }]);
});

test('W2 keeps the declared effect when both relation reads show a replacement', async () => {
  const changed = [edges[0], { id: 'B-3', dependency_type: 'blocks' }];

  const result = await directConditions(
    'A-root',
    needs,
    changed,
    changed,
    async () => ({ owner_root: '/one', status: 'closed' }),
    async () => null
  );

  expect(result.attention).toBe(true);
  expect(result.reasons).toContainEqual({
    bead_id: 'B-2',
    code: 'edge_changed'
  });
});

test('W2 distinguishes an unreadable private ledger from a missing table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-ledger-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const delivery = path.join(dir, 'delivery');
  fs.mkdirSync(delivery, { mode: 0o700 });
  const file = path.join(delivery, 'v1.sqlite');
  new DatabaseSync(file).close();
  fs.chmodSync(file, 0o600);

  const absent = readDirectLedger('/one', dir);
  fs.chmodSync(file, 0o644);
  const unsafe = readDirectLedger('/one', dir);

  expect(absent).toEqual([]);
  expect(unsafe).toBeNull();
});

test.each([
  'busy',
  'modal_blocked',
  'user_typing',
  'relay_unconfirmed',
  'startup_screen',
  'not_confirmed',
  'interrupted'
])('W4 returns the start slot for confirmed input wait %s', (code) => {
  const reply = { state: 'waiting', outcome: 'in_progress', code };

  const update = deliveryUpdate(reply, 100);

  expect(update).toMatchObject({ state: 'input', slot: false });
});

test.each(['workspace_changed', 'approval_missing'])(
  'W4 preserves a blocked return after %s',
  (code) => {
    const reply = { state: 'blocked', outcome: 'refused', code };

    const update = deliveryUpdate(reply, 100);

    expect(update).toMatchObject({ state: 'attention', slot: false });
  }
);
