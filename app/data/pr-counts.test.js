import { expect, test } from 'vitest';
import { prCounts } from './pr-counts.js';

test('counts a PR waiting for the merge decision in 대기 beside a shelf a person made', () => {
  const queue = {
    pr_wait: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }, { bead_id: 'A-3' }],
    merge_shelved: {
      'A-2': { at: 1 },
      'A-3': { at: 1, source: 'merge_decision' }
    }
  };

  const counts = prCounts(queue);

  expect(counts).toEqual({ total: 3, waiting: 2, shelved: 1 });
});
