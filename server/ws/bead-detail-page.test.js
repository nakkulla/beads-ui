import { expect, test } from 'vitest';
import { beadDetailPage } from './worker-handlers.js';

test('paginates tied timestamps without duplicates when the cursor row disappears', () => {
  const records = Array.from({ length: 41 }, (_, i) => ({
    event_id: `event-${String(i).padStart(2, '0')}`,
    at: 100
  }));

  const first = beadDetailPage(records, 'event_id', 'at', null);
  const next = beadDetailPage(
    records.filter((row) => row.event_id !== first.cursor?.id),
    'event_id',
    'at',
    first.cursor
  );
  const last = beadDetailPage(records, 'event_id', 'at', next.cursor);

  expect([first.items.length, next.items.length, last.items.length]).toEqual([
    20, 20, 1
  ]);
  expect([...first.items, ...next.items, ...last.items]).toEqual(
    records.slice().reverse()
  );
});
