import { expect, test } from 'vitest';

test('completes the isolated rollout with newly active and undeclared targets', async () => {
  const { rehearse } = await import('./repo-verification-rollout.js');
  const started = Date.now();

  const results = await rehearse(
    ['targets', 'seats'],
    [
      { workspace: 'first', integration: 'direct' },
      { workspace: 'second', integration: 'wrapped' },
      { workspace: 'extra', integration: 'none' }
    ]
  );

  expect(results[0].runs.map((row) => row.workspace).sort()).toEqual([
    'first',
    'second'
  ]);
  expect(results[1].seats).toEqual([6, 5, 6]);
  console.info(
    'C3 isolated targets and seats elapsed_ms',
    Date.now() - started
  );
  expect(Date.now() - started).toBeLessThan(550000);
}, 120000);
