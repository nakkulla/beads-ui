import { expect, test, vi } from 'vitest';
import { VerificationSeats } from './verification-seats.js';

/**
 * @param {number} seq
 * @param {number} granted
 */
function reply(seq, granted) {
  return { version: 1, seq, granted, issue_granted: granted };
}

test('reports transitions in order and yields the first free seat', async () => {
  /** @type {any[]} */
  const reports = [];
  const seats = new VerificationSeats(async (body) => {
    const report = JSON.parse(body);
    reports.push(report);
    return reply(report.seq, report.seq === 3 ? 1 : 2);
  }, 2);
  const start = vi.fn();
  seats.open(['a', 'b', 'c']);
  for (const file of ['a', 'b', 'c']) {
    seats.take(file, start);
  }
  await seats.flush();

  seats.release('a');
  await seats.flush();
  expect(start.mock.calls.flat()).toEqual(['a', 'b']);
  seats.sample();
  await seats.flush();

  expect(start.mock.calls.flat()).toEqual(['a', 'b', 'c']);
  expect(reports).toEqual([
    { version: 1, seq: 1, pending: ['a', 'b', 'c'], running: [] },
    { version: 1, seq: 2, pending: ['c'], running: ['a', 'b'] },
    { version: 1, seq: 3, pending: ['c'], running: ['b'] },
    { version: 1, seq: 4, pending: ['c'], running: ['b'] },
    { version: 1, seq: 5, pending: [], running: ['b', 'c'] }
  ]);
});

test.each([
  { version: 2 },
  { seq: 2 },
  { granted: 0 },
  { granted: 1.5 },
  { issue_granted: 0 },
  { issue_granted: '2' }
])('replays the exact report on an invalid answer %j', async (invalid) => {
  const exchange = vi
    .fn(
      /** @returns {Promise<unknown>} */ async (body) =>
        reply(JSON.parse(body).seq, 1)
    )
    .mockResolvedValueOnce({ ...reply(1, 2), ...invalid });
  const seats = new VerificationSeats(exchange, 2);
  const start = vi.fn();

  seats.open(['a', 'b']);
  seats.take('a', start);
  seats.take('b', start);
  await seats.flush();

  expect(exchange.mock.calls[1][0]).toBe(exchange.mock.calls[0][0]);
  expect(start.mock.calls.flat()).toEqual(['a']);
});

test('reserves one recheck after the original files leave the allocation', async () => {
  /** @type {unknown[]} */
  const reports = [];
  const seats = new VerificationSeats(async (body) => {
    const row = JSON.parse(body);
    reports.push(row);
    return reply(row.seq, 1);
  }, 1);
  seats.open(['file', 'alone', 'recheck']);
  seats.take('file', () => {});
  await seats.flush();
  seats.release('file');
  await seats.finishFiles();
  await seats.finish('alone');

  const allowed = await seats.begin('recheck');
  await seats.finish('recheck');

  expect(allowed).toBe(true);
  expect(reports.slice(-3)).toMatchObject([
    { running: [], pending: ['recheck'] },
    { running: ['recheck'], pending: [] },
    { running: [], pending: [] }
  ]);
});

test('keeps the initial limit after two definite first-report refusals', async () => {
  const exchange = vi.fn().mockResolvedValue(null);
  const seats = new VerificationSeats(exchange, 1);
  const start = vi.fn();

  seats.open(['a', 'b']);
  seats.take('a', start);
  seats.take('b', start);
  await seats.flush();

  expect(exchange).toHaveBeenCalledTimes(2);
  expect(start.mock.calls.flat()).toEqual(['a']);
  expect(seats.lost).toBe(false);
});

test('never falls back after a missing answer even if the retry is refused', async () => {
  const exchange = vi
    .fn()
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValue(null);
  const seats = new VerificationSeats(exchange, 1, Date.now() + 450);
  const start = vi.fn();

  seats.open(['a']);
  seats.take('a', start);
  await seats.flush();

  expect(exchange.mock.calls.length).toBeGreaterThan(1);
  expect(start).not.toHaveBeenCalled();
  expect(seats.lost).toBe(true);
});
