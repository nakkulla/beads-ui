import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { createServer, get } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../test/remove-temp-dir.js';
import { createApp } from './app.js';
import { bdHealthSnapshot, resetBdCapabilityState } from './bd-capability.js';
import { startHealthDiagnostics } from './health-diagnostics/index.js';
import { appendDiagnostic } from './health-diagnostics/journal.js';
import { checkHealth } from './health.js';
import {
  observeTimings,
  receivedAt,
  startPhase,
  submitResponse,
  traceRequest
} from './ws/request-timing.js';

const TOKEN = 'abc01234'.repeat(4);
const HASH = createHash('sha256').update(TOKEN).digest('hex');
const HEADER = 'x-bdui-health-id';
const START = 1_800_000_000_000;
const LIMIT = 1 << 20;
/** @type {Array<() => unknown>} */
const cleanup = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) {
    await dispose();
  }
  vi.useRealTimers();
  resetBdCapabilityState();
});

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-diagnostics-'));
  cleanup.push(() => removeTempDir(root));
  return root;
}

function deferred() {
  /** @type {() => void} */
  let release = () => {};
  const promise = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  return { promise, release };
}

/** @param {((line:string) => Promise<void>) | undefined} [write] */
function observe(write) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  /** @type {any[]} */
  const rows = [];
  let elapsed = 0;
  let skew = 0;
  const monitor = startHealthDiagnostics({
    clock: () => ({ at_ms: START + elapsed + skew, mono_ms: elapsed }),
    write:
      write ||
      (async (line) => {
        rows.push(JSON.parse(line));
      })
  });
  cleanup.push(monitor.stop);
  return {
    monitor,
    rows,
    /**
     * @param {number} ms
     * @param {number} [move]
     */
    advance(ms, move = 0) {
      elapsed += ms;
      skew += move;
      vi.advanceTimersByTime(250);
    }
  };
}

/**
 * @param {ReturnType<typeof startHealthDiagnostics> | undefined} monitor
 * @param {Parameters<typeof createApp>[0]['health_probes']} [probes]
 */
async function serve(monitor, probes = {}) {
  const root = workspace();
  const app = createApp({
    host: '127.0.0.1',
    port: 0,
    app_dir: root,
    root_dir: root,
    frontend_mode: 'live',
    health_diagnostics: () => monitor,
    runtime_identity: () => ({ source_repo: 'PRIVATE' }),
    health_probes: {
      bd_probe: () => true,
      db_probe: () => true,
      bd_capability_probe: async () => ({
        ok: true,
        diagnostics: { status: 'PRIVATE' }
      }),
      ...probes
    }
  });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });
  const socket = server.address();
  if (!socket || typeof socket === 'string') {
    throw new Error('missing test address');
  }
  return `http://127.0.0.1:${socket.port}`;
}

test.each(['bd', 'db', 'capability', 'records', 'worker', 'runtime'])(
  'records both ends of a delayed %s check',
  async (delayed) => {
    /** @type {import('./ws/request-timing.js').Timing[]} */
    const events = [];
    let time = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    const stop = observeTimings((entry) => events.push(entry));
    cleanup.push(stop);
    /** @param {string} phase */
    function probe(phase) {
      if (phase === delayed) {
        time += 5300;
      }
      return true;
    }

    const result = await traceRequest('healthz', receivedAt(), () =>
      checkHealth({
        bd_probe: () => probe('bd'),
        db_probe: () => probe('db'),
        bd_capability_probe: async () => ({
          ok: probe('capability'),
          diagnostics: {}
        }),
        records_probe: () => probe('records'),
        worker_status: () => ({
          auto_advance: probe('worker'),
          running_count: 0,
          auto_merge: false,
          manual_merge_continuation: { schema_version: 2 }
        }),
        runtime_identity: () => probe('runtime')
      })
    );

    expect(result.ok).toBe(true);
    expect(events.find((event) => event.phase === delayed)).toMatchObject({
      offset_ms: 0,
      duration_ms: 5300,
      result: 'ok'
    });
  }
);

test('keeps one response and the same command count while a diagnostic write stalls', async () => {
  const stalled = deferred();
  /** @type {Array<{status:number,body:unknown,commands:number}>} */
  const calls = [];
  for (const enabled of [false, true]) {
    resetBdCapabilityState();
    const monitor = enabled
      ? observe(async () => {
          await stalled.promise;
        }).monitor
      : undefined;
    let commands = 0;
    const url = await serve(monitor, {
      db_probe: () => false,
      bd_capability_probe: () =>
        bdHealthSnapshot({
          primary_workspace: { workspace_key: 'PRIVATE' },
          run_json: async (/** @type {string[]} */ args) => {
            commands++;
            return {
              ok: true,
              data: args[0] === 'version' ? { version: '1.2.0' } : [],
              protocol: { format: 'bare', schema_version: null }
            };
          }
        })
    });

    const response = await fetch(url + '/healthz', {
      headers: { [HEADER]: TOKEN }
    });
    calls.push({
      status: response.status,
      body: await response.json(),
      commands
    });
  }
  stalled.release();

  expect(calls[0]).toMatchObject({
    status: 503,
    body: { ok: false },
    commands: 4
  });
  expect(calls[1]).toEqual(calls[0]);
});

test('separates receive, submission and finish while withholding raw headers and sensitive inputs', async () => {
  const { monitor, rows } = observe();
  const url = await serve(monitor);
  const inputs = [
    TOKEN,
    TOKEN,
    '',
    'PRIVATE',
    'A'.repeat(32),
    TOKEN + ',' + TOKEN
  ];

  for (const value of inputs) {
    const response = await fetch(url + '/healthz?PRIVATE', {
      headers: value ? { [HEADER]: value } : {}
    });
    await response.text();
    expect(response.status).toBe(200);
  }
  await monitor.idle();

  expect(rows.slice(0, 3).map((row) => row.event)).toEqual([
    'receive',
    'submit',
    'finish'
  ]);
  expect(
    rows.filter((row) => row.event === 'receive').map((row) => row.link)
  ).toEqual([HASH, null, null, null, null, null]);
  expect(rows[3].duplicate_of).toBe(rows[0].request);
  expect(new Set(rows.map((row) => row.request)).size).toBe(inputs.length);
  expect(JSON.stringify(rows)).not.toMatch(
    new RegExp(`${TOKEN}|PRIVATE|127\\.0|healthz`)
  );
});

test('rejects repeated header lines and records late completion after the client disconnects', async () => {
  const { monitor, rows } = observe();
  const waiting = deferred();
  const ready = deferred();
  const url = await serve(monitor, {
    db_probe: async () => {
      ready.release();
      await waiting.promise;
      return true;
    }
  });

  const request = get(url + '/healthz', {
    headers: { [HEADER]: [TOKEN, TOKEN] }
  });
  request.on('error', () => {});
  await ready.promise;
  request.destroy();
  await vi.waitFor(() =>
    expect(rows.map((r) => r.event)).toEqual(['receive', 'close'])
  );
  waiting.release();
  await vi.waitFor(() => expect(rows).toHaveLength(3));

  expect(rows[0].link).toBeNull();
  expect(rows[1].phases).toContainEqual(
    expect.objectContaining({ phase: 'db', end_ms: null })
  );
  expect(rows[2]).toMatchObject({
    event: 'submit',
    after_close: true,
    request: rows[0].request
  });
  expect(rows[2].phases).toContainEqual(
    expect.objectContaining({ phase: 'db', end_ms: expect.any(Number) })
  );
});

test('attributes overlapping shared commands only to the initiating request and reports joins and reuse', async () => {
  const { monitor, rows } = observe();
  const gate = deferred();
  let commands = 0;
  const url = await serve(monitor, {
    bd_probe: async () => {
      await gate.promise;
      return true;
    },
    bd_capability_probe: () =>
      bdHealthSnapshot({
        primary_workspace: { workspace_key: 'PRIVATE' },
        run_json: async (/** @type {string[]} */ args) => {
          commands++;
          const complete = startPhase('command');
          await gate.promise;
          complete();
          return {
            ok: true,
            data: args[0] === 'version' ? { version: '1.2.0' } : [],
            protocol: { format: 'bare', schema_version: null }
          };
        }
      })
  });

  const requests = [fetch(url + '/healthz'), fetch(url + '/healthz')];
  await vi.waitFor(() => expect(rows).toHaveLength(2));
  gate.release();
  await Promise.all(requests);
  await fetch(url + '/healthz');
  await monitor.idle();

  const reports = rows.filter((row) => row.event === 'submit');
  const joined = reports.find((row) =>
    row.phases.some((/** @type {any} */ p) => p.phase === 'version-join')
  );
  expect(joined.phases).not.toContainEqual(
    expect.objectContaining({ phase: 'command' })
  );
  expect(joined.phases).toContainEqual(
    expect.objectContaining({ phase: 'list-join' })
  );
  expect(reports[2].phases).toContainEqual(
    expect.objectContaining({ phase: 'version-cache' })
  );
  const owner = reports.find((row) =>
    row.phases.some((/** @type {any} */ p) => p.phase === 'version-new')
  );
  expect(
    owner.phases.filter((/** @type {any} */ p) => p.phase === 'command')
  ).toHaveLength(4);
  const [bd, capability] = ['bd', 'capability'].map((name) =>
    owner.phases.find((/** @type {any} */ p) => p.phase === name)
  );
  expect(bd.end_ms).toBeGreaterThan(capability.start_ms);
  expect(commands).toBe(4);
});

test('records the late timer boundaries before health receipt and counts only other HTTP requests', async () => {
  const { monitor, rows, advance } = observe();
  const url = await serve(monitor);
  const active = new EventEmitter();
  const aborted = new EventEmitter();
  monitor.http(active);
  monitor.http(aborted);

  advance(5400);
  aborted.emit('close');
  await fetch(url + '/healthz');
  await fetch(url + '/api/config?PRIVATE');
  traceRequest('get-session-defaults', receivedAt(), () =>
    submitResponse(true, () => {})
  );
  for (let i = 0; i < 39; i++) {
    advance(250);
  }
  active.emit('finish');
  active.emit('close');
  await monitor.idle();

  expect(rows[0]).toMatchObject({
    event: 'gap',
    due_ms: START + 250,
    at_ms: START + 5400,
    late_ms: 5150
  });
  expect(rows[1]).toMatchObject({ event: 'receive', at_ms: START + 5400 });
  const traffic = rows.find((row) => row.event === 'traffic');
  expect(traffic).toMatchObject({
    received: 3,
    finished: 1,
    closed: 1,
    active: 1,
    oldest_ms: 15150,
    max_ms: 0,
    settings: {
      'get-session-defaults': { count: 1, max_ms: expect.any(Number) }
    }
  });
  expect(JSON.stringify(rows)).not.toContain('PRIVATE');
});

test('marks missing comparisons, clock movement and a new server instance independently', async () => {
  const first = observe();
  first.advance(1250, -5000);
  first.advance(13750);
  await first.monitor.idle();
  first.monitor.stop();
  const second = observe();

  second.advance(15000);
  await second.monitor.idle();

  expect(first.rows[0]).toMatchObject({ event: 'gap', clock_changed: true });
  expect(first.rows.at(-1)).toMatchObject({
    event: 'traffic',
    received: 0,
    max_ms: null,
    oldest_ms: null,
    clock_changed: true
  });
  expect(second.rows[0].instance).not.toBe(first.rows[0].instance);
});

test('serializes writes, bounds waiting work at 128 and reports excess and failed records', async () => {
  const gate = deferred();
  /** @type {any[]} */
  const saved = [];
  let attempts = 0;
  const { monitor, advance } = observe(async (line) => {
    if (++attempts === 1) {
      await gate.promise;
      throw new Error('PRIVATE');
    }
    saved.push(JSON.parse(line));
  });

  advance(1250);
  await Promise.resolve();
  for (let i = 0; i < 70; i++) {
    advance(15000);
  }
  expect(attempts).toBe(1);
  gate.release();
  await monitor.idle();

  expect(saved).toHaveLength(128);
  expect(saved[0].lost).toBe(13);
  expect(JSON.stringify(saved)).not.toContain('PRIVATE');
});

test.each([
  'dir-link',
  'dir-mode',
  'file-link',
  'hardlink',
  'file-mode',
  'archive'
])(
  'rejects the unsafe %s and resumes private logging after repair',
  async (unsafe) => {
    const root = workspace();
    const dir = path.join(root, 'health-diagnostics');
    const file = path.join(dir, 'server.jsonl');
    const target = path.join(root, 'PRIVATE');
    fs.writeFileSync(target, 'private', { mode: 0o600 });
    if (unsafe === 'dir-link') {
      fs.symlinkSync(root, dir);
    } else {
      fs.mkdirSync(dir, { mode: 0o700 });
      if (unsafe === 'file-link') {
        fs.symlinkSync(target, file);
      } else if (unsafe === 'hardlink') {
        fs.linkSync(target, file);
      } else if (unsafe === 'file-mode') {
        fs.writeFileSync(file, '');
        fs.chmodSync(file, 0o644);
      } else if (unsafe === 'archive') {
        fs.symlinkSync(target, file + '.1');
        fs.writeFileSync(file, Buffer.alloc(LIMIT), { mode: 0o600 });
      } else {
        fs.chmodSync(dir, 0o755);
      }
    }

    await expect(appendDiagnostic(root, '{}\n')).rejects.toThrow();
    fs.rmSync(dir, { recursive: true });
    await appendDiagnostic(root, '{}\n');

    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe('{}\n');
    expect(fs.readFileSync(target, 'utf8')).toBe('private');
    expect(fs.existsSync(path.join(root, 'server.jsonl'))).toBe(false);
  }
);

test('resumes after an interrupted last line without sacrificing the next complete sample', async () => {
  const root = workspace();
  const file = path.join(root, 'health-diagnostics', 'server.jsonl');
  await appendDiagnostic(root, '{}\n');
  fs.appendFileSync(file, '{"partial":');

  await appendDiagnostic(root, '{"fresh":true}\n');

  expect(fs.readFileSync(file, 'utf8').split('\n').at(-2)).toBe(
    '{"fresh":true}'
  );
});

test('retains three failures with both adjacent successful checks for an hour across a generation boundary', async () => {
  const root = workspace();
  const file = path.join(root, 'health-diagnostics', 'server.jsonl');
  let healthy = true;
  const { monitor, advance, rows } = observe();
  let current = START;
  const url = await serve(monitor, {
    db_probe: () => healthy,
    bd_capability_probe: () =>
      bdHealthSnapshot({
        primary_workspace: { workspace_key: 'test' },
        now: () => current,
        run_json: async (/** @type {string[]} */ args) => {
          for (const phase of ['lane', 'slot', 'command', 'decode']) {
            startPhase(phase)();
          }
          return {
            ok: true,
            data: args[0] === 'version' ? { version: '1.2.0' } : [],
            protocol: { format: 'bare', schema_version: null }
          };
        }
      })
  });
  let max_bytes = 0;

  for (let i = 0; i < 245; i++) {
    healthy = i === 0 || i > 3;
    current = START + 15000 * i;
    const response = await fetch(url + '/healthz', {
      headers: { [HEADER]: i.toString(16).padStart(32, '0') }
    });
    await response.text();
    for (const kind of ['get-workspace-accounts', 'get-session-defaults']) {
      traceRequest(kind, receivedAt(), () => submitResponse(true, () => {}));
    }
    for (let tick = 0; tick < 60; tick++) {
      advance(250);
    }
    await monitor.idle();
    const block = rows
      .splice(0)
      .map((row) => JSON.stringify(row) + '\n')
      .join('');
    max_bytes = Math.max(max_bytes, Buffer.byteLength(block));
    if (i === 0) {
      fs.mkdirSync(path.dirname(file), { mode: 0o700 });
      fs.writeFileSync(file, Buffer.alloc(LIMIT - 2 * max_bytes, 10), {
        mode: 0o600
      });
    }
    await appendDiagnostic(root, block);
  }

  const submissions = [file + '.1', file].flatMap((name) => {
    expect(fs.statSync(name).size).toBeLessThanOrEqual(LIMIT);
    expect(fs.statSync(name).mode & 0o777).toBe(0o600);
    return fs
      .readFileSync(name, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.event === 'submit');
  });
  expect(max_bytes).toBeLessThanOrEqual(4096);
  console.info('health diagnostics maximum bytes per 15s', max_bytes);
  expect(submissions).toHaveLength(245);
  expect(submissions.slice(0, 5).map((row) => row.result)).toEqual([
    'ok',
    'error',
    'error',
    'error',
    'ok'
  ]);
  expect(submissions.at(-1).at_ms - submissions[4].at_ms).toBe(3600000);
}, 15000);
