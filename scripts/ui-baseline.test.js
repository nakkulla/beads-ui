import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, test } from 'vitest';
import { adviseWording } from '../server/worker/advisory-check.js';
import { handleMessage } from '../server/ws/connection.js';

/**
 * @param {string[]} args
 * @param {string} [entry]
 */
function run(args, entry = 'ui-baseline.mjs') {
  const result = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, entry), ...args],
    {
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        BEADS_DB: 'SECRET_DATABASE',
        DEBUG: 'SECRET_DEBUG'
      }
    }
  );
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    report: JSON.parse(result.stdout || '{}')
  };
}

/** @type {ReturnType<typeof run>} */
let baseline;
beforeAll(() => {
  baseline = run(['--delay-ms', '12']);
}, 35000);

test('separates repository, slot, command and address delays in the same request trace', () => {
  expect(baseline.status).toBe(0);
  const row = baseline.report.samples.find(
    (/** @type {any} */ sample) =>
      sample.repos === 2 &&
      sample.load === 'delayed' &&
      sample.visit === 'first'
  );

  for (const phase of ['lane', 'slot', 'command', 'address']) {
    expect(
      row.events.some(
        (/** @type {any} */ event) =>
          event.phase === phase && event.duration_ms >= 9
      ),
      phase
    ).toBe(true);
  }
  const event = row.events.find(
    (/** @type {any} */ item) => item.kind === 'get-session-defaults'
  );
  expect(
    row.events
      .filter((/** @type {any} */ item) => item.request === event.request)
      .map((/** @type {any} */ item) => item.phase)
  ).toEqual([
    'receive',
    'lane',
    'slot',
    'command',
    'decode',
    'address',
    'submit'
  ]);
});

test('distinguishes fresh, joined and cached checks from Worker status', () => {
  const phases = new Set(
    baseline.report.samples?.flatMap((/** @type {any} */ sample) =>
      sample.events
        .filter((/** @type {any} */ event) => event.kind === 'healthz')
        .map((/** @type {any} */ event) => event.phase)
    )
  );

  for (const phase of [
    'version-new',
    'version-join',
    'version-cache',
    'list-new',
    'list-join',
    'list-cache',
    'worker'
  ]) {
    expect(phases.has(phase), phase).toBe(true);
  }
});

test('observes both editors and the next execution for each visit, repository count and load', () => {
  const samples = baseline.report.samples || [];
  const keys = samples.map((/** @type {any} */ sample) =>
    [sample.repos, sample.load, sample.visit].join('/')
  );

  expect(new Set(keys).size).toBe(8);
  for (const sample of samples) {
    expect(sample.milestones).toEqual({
      card: expect.any(Number),
      editable: expect.any(Number),
      saved: expect.any(Number),
      worker: expect.any(Number),
      monitor: expect.any(Number),
      dispatch: expect.any(Number)
    });
    expect(sample.milestones.dispatch).toBeGreaterThanOrEqual(
      sample.milestones.saved
    );
  }
  expect(baseline.report).toMatchObject({
    attempts: 8,
    successes: 8,
    timeouts: 0
  });
});

test('keeps raw client ids, paths, credentials and command lines out of the report', () => {
  expect(baseline.report.successes).toBe(8);
  expect(baseline.output).not.toMatch(
    /SECRET_|workflow_session_defaults|--sandbox|--json|root_dir|fixture\.invalid|\.beads/
  );
});

test('keeps a refused reply unchanged when the observer fails', async () => {
  const { observeTimings } = await import('../server/ws/request-timing.js');
  /** @type {string[]} */
  const replies = [];
  const ws = /** @type {any} */ ({
    send: (/** @type {string} */ data) => replies.push(data)
  });
  const request = Buffer.from(
    JSON.stringify({
      id: 'SECRET_ID',
      type: 'get-session-defaults',
      payload: { root_dir: 'SECRET_BAD_ROOT' }
    })
  );
  await handleMessage(ws, request);
  const detach = observeTimings(() => {
    throw new Error('cannot observe');
  });

  try {
    await handleMessage(ws, request);
  } finally {
    detach();
  }

  expect(replies).toHaveLength(2);
  expect(JSON.parse(replies[1])).toMatchObject({
    ok: false,
    error: { code: 'bad_request' }
  });
  expect(replies[1]).toBe(replies[0]);
});

test('stops the sample on a request deadline and excludes it from successes', () => {
  const result = run(['--request-ms', '1']);

  expect(result.status).toBe(1);
  expect(result.report).toMatchObject({
    status: 'request-timeout',
    attempts: 1,
    successes: 0,
    timeouts: 1,
    samples: []
  });
}, 35000);

test('counts the bd deadline once and keeps only the two completed visits', () => {
  const result = run(['--delay-ms', '2150', '--run-ms', '15000']);

  expect(result.status).toBe(1);
  expect(result.report).toMatchObject({
    status: 'command-timeout',
    attempts: 3,
    successes: 2,
    timeouts: 1,
    unfinished: { repos: 1, load: 'delayed', visit: 'first' }
  });
  expect(result.report.samples).toHaveLength(2);
  expect(Object.keys(result.report.summary)).toEqual([
    '1/normal/first',
    '1/normal/return'
  ]);
}, 35000);

test('cuts off the process at the run deadline before it can start a second sample', () => {
  const result = run(['--run-ms', '1']);

  expect(result.status).toBe(1);
  expect(result.report).toMatchObject({
    status: 'run-timeout',
    successes: 0,
    samples: []
  });
});

test('refuses to start the session outside the isolated runner', () => {
  const result = run([], 'lib/ui-baseline-session.mjs');

  expect(result.status).toBe(1);
  expect(result.report).toMatchObject({
    status: 'isolation-failed',
    attempts: 0
  });
  expect(result.output).not.toMatch(/SECRET_/);
});

test('links both change examples to a full checklist and a verified feature', () => {
  adviseWording('design-system change examples', () => {
    const docs = path.join(import.meta.dirname, '../docs');
    const guide = readFileSync(path.join(docs, 'design-system.md'), 'utf8');
    const ledger = readFileSync(path.join(docs, 'ui-baseline.md'), 'utf8');

    const examples = guide
      .split('\n')
      .filter((line) => /^\|\s*(CHIP|SETTING)\s*\|/.test(line))
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim())
      );

    expect(examples.map(([kind]) => kind)).toEqual(['CHIP', 'SETTING']);
    for (const row of examples) {
      expect(row).toHaveLength(9);
      expect(row).not.toContain('');
      expect(row[7]).toMatch(/^[A-F]\d\d$/);
      expect(ledger).toContain('| ' + row[7] + ' |');
    }
  });
});

test('maps each feature to an existing named preservation test', () => {
  adviseWording('ui-baseline preservation tests', () => {
    const root = path.join(import.meta.dirname, '..');
    const ledger = readFileSync(path.join(root, 'docs/ui-baseline.md'), 'utf8');
    const rows = ledger
      .split('\n')
      .filter((line) => /^\|\s*[A-Z]\d\d\s*\|/.test(line));

    const groups = { A: 15, B: 23, C: 13, D: 15, E: 16, F: 12 };
    expect(rows.map((row) => row.split('|')[1].trim())).toEqual(
      Object.entries(groups).flatMap(([group, count]) =>
        Array.from(
          { length: count },
          (_, index) => group + String(index + 1).padStart(2, '0')
        )
      )
    );
    for (const row of rows) {
      const cells = row
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      expect(cells, row).toHaveLength(9);
      expect(cells, row).not.toContain('');
      const [, file, title] =
        /^`([\w./-]+\.test\.js)` (.+)$/.exec(cells[8]) || [];
      expect(file, row).toBeTruthy();
      const source = readFileSync(path.join(root, file), 'utf8');
      expect(source, row).toContain("test('" + title + "'");
    }
  });
});
