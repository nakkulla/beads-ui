import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { info } from 'node:console';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { createApp } from '../../server/app.js';
import { startHealthDiagnostics } from '../../server/health-diagnostics/index.js';
import { RECORD_DISCORD, opsCalls } from '../../test/ops-sender.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';

vi.setConfig({ testTimeout: 30_000 });

const WATCH = fileURLToPath(new URL('./health-watch', import.meta.url));
const RUN_ID = 'a'.repeat(32);
const VERSION = 'test-version';
const OPENED_AT = 1_800_000_000_000;
/** @type {Array<() => Promise<void>>} */
const cleanup = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) {
    await dispose();
  }
});

/** @param {{ discord_body?: string, handle?: http.RequestListener }} [options] */
async function fixture(options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-health-watch-'));
  const state_dir = path.join(home, 'state');
  const marker_dir = path.join(home, 'worktrees');
  fs.mkdirSync(path.join(home, 'bin'));
  fs.mkdirSync(marker_dir);
  fs.writeFileSync(
    path.join(home, 'bin', 'discord'),
    `#!/bin/sh
${RECORD_DISCORD}
${options.discord_body ?? ''}
`,
    { mode: 0o700 }
  );
  let status = 200;
  let body = '{"ok":true,"runtime":{"source_sha":"older"}}';
  let stalled = false;
  /** @type {string[][]} */
  const headers = [];
  const server = http.createServer((request, response) => {
    headers.push(request.headersDistinct['x-bdui-health-id'] || []);
    if (options.handle) {
      options.handle(request, response);
      return;
    }
    if (request.url !== '/healthz') {
      response.end('{"ok":true}');
      return;
    }
    response.writeHead(status, { Location: '/moved' });
    if (stalled) {
      response.write('{');
      return;
    }
    response.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('health fixture did not bind');
  }
  cleanup.push(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
    removeTempDir(home);
  });
  const url = `http://127.0.0.1:${address.port}/healthz`;
  const journal = path.join(state_dir, 'diagnostics', 'watch.jsonl');

  return {
    state_dir,
    marker_dir,
    headers,
    journal,
    samples() {
      return fs
        .readFileSync(journal, 'utf8')
        .trim()
        .split('\n')
        .map((row) => JSON.parse(row));
    },
    /**
     * @param {number} code
     * @param {string} content
     */
    respond(code, content) {
      status = code;
      body = content;
    },
    stall() {
      stalled = true;
    },
    /** @param {string[]} [python_args] */
    run(python_args = []) {
      return execute(
        ['-I', ...python_args, WATCH, state_dir, url, marker_dir, VERSION],
        {
          ...process.env,
          HOME: home
        }
      );
    },
    calls: () => opsCalls(home),
    alerts() {
      return opsCalls(home).map((args) => args[args.indexOf('-t') + 1]);
    },
    pushes() {
      return opsCalls(home).filter(
        (args) => args[3] === 'outage' && !args.includes('--silent')
      );
    },
    state() {
      return JSON.parse(
        fs.readFileSync(path.join(state_dir, 'incident.json'), 'utf8')
      );
    },
    /** @param {Record<string, unknown>} [overrides] */
    markRestart(overrides = {}) {
      fs.writeFileSync(
        path.join(marker_dir, '.repo-ops-deploy.restart.json'),
        JSON.stringify({
          schema: 1,
          started_at: Date.now(),
          restart_run_id: RUN_ID,
          ...overrides
        })
      );
    }
  };
}

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ status: number|null, stderr: string }>}
 */
function execute(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', args, { env });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

/**
 * @param {string} marker_dir
 * @param {string} [restart_run_id]
 */
async function holdDeployLocks(marker_dir, restart_run_id) {
  const child = spawn('python3', [
    '-I',
    '-c',
    `
import fcntl, pathlib, sys
root = pathlib.Path(sys.argv[1])
deploy = (root / ".repo-ops-deploy.lock").open("w")
fcntl.flock(deploy, fcntl.LOCK_EX)
if len(sys.argv) == 3:
    owner = (root / ".repo-ops-deploy.restart-owner.lock").open("w")
    fcntl.flock(owner, fcntl.LOCK_EX)
    owner.write(sys.argv[2])
    owner.flush()
print("locked", flush=True)
sys.stdin.read()
`,
    marker_dir,
    ...(restart_run_id === undefined ? [] : [restart_run_id])
  ]);
  const exited = once(child, 'exit');
  cleanup.push(async () => {
    child.stdin.end();
    await exited;
  });
  await once(child.stdout, 'data');
}

test('leaves the initial healthy sample quiet regardless of the source commit', async () => {
  const env = await fixture();

  const result = await env.run();

  expect(result.status, result.stderr).toBe(0);
  expect(env.alerts()).toEqual([]);
});

test('joins one failed watch request to its actual server submission without its raw id', async () => {
  /** @type {any[]} */
  const rows = [];
  const monitor = startHealthDiagnostics({
    write: async (line) => {
      rows.push(JSON.parse(line));
    }
  });
  cleanup.push(async () => monitor.stop());
  const env = await fixture({
    handle: (request, response) => app(request, response)
  });
  const app = createApp({
    host: '127.0.0.1',
    port: 0,
    app_dir: env.marker_dir,
    root_dir: env.marker_dir,
    frontend_mode: 'live',
    health_diagnostics: () => monitor,
    health_probes: {
      bd_probe: () => true,
      db_probe: () => false,
      bd_capability_probe: async () => ({
        ok: true,
        diagnostics: { secret: 'PRIVATE' }
      })
    }
  });

  const result = await env.run();
  await monitor.idle();

  expect(result.status, result.stderr).toBe(0);
  const [sample] = env.samples();
  expect(sample).toMatchObject({ category: 'http', status: 503 });
  expect(rows.filter((row) => row.event === 'submit')).toMatchObject([
    { link: sample.link, result: 'error' }
  ]);
  expect(JSON.stringify(rows)).not.toContain(env.headers[0][0]);
  expect(JSON.stringify(rows)).not.toContain('PRIVATE');
});

test.each([
  ['ok', 200, '{"ok":true,"secret":"PRIVATE"}', 'parse'],
  ['http', 503, '{"ok":true,"secret":"PRIVATE"}', 'headers'],
  ['semantic', 200, '{"ok":1,"secret":"PRIVATE"}', 'parse'],
  ['json', 200, '{PRIVATE', 'parse'],
  ['encoding', 200, Buffer.from([0xff]), 'parse'],
  ['short_body', 200, '{"ok":true}', 'body'],
  ['disconnect', 200, '', 'headers']
])(
  'records one hashed probe and the %s outcome without exposing the response',
  async (category, code, body, stage) => {
    const env = await fixture({
      handle(_request, response) {
        if (category === 'disconnect') {
          response.destroy();
          return;
        }
        if (category === 'short_body') {
          response.setHeader('Content-Length', 64);
        }
        response.writeHead(code);
        response.end(body);
      }
    });

    const result = await env.run();

    expect(result.status, result.stderr).toBe(0);
    expect(env.headers).toEqual([[expect.stringMatching(/^[0-9a-f]{32}$/)]]);
    const token = env.headers[0][0];
    const samples = env.samples();
    expect(samples).toEqual([
      expect.objectContaining({
        link: createHash('sha256').update(token).digest('hex'),
        stage,
        category,
        ok: category === 'ok',
        clock_changed: false,
        elapsed_ms: expect.any(Number),
        start_ms: expect.any(Number),
        end_ms: expect.any(Number)
      })
    ]);
    expect(JSON.stringify(samples)).not.toMatch(
      new RegExp(`${token}|PRIVATE|127\\.0|healthz|Traceback`)
    );
  }
);

test('times out before headers and keeps the installer verdict under the same deadline', async () => {
  const env = await fixture({ handle() {} });
  fs.mkdirSync(env.state_dir, { mode: 0o700 });
  fs.writeFileSync(
    path.join(env.state_dir, 'check-request.json'),
    JSON.stringify({
      version: VERSION,
      nonce: 'PRIVATE',
      expires_at: Date.now() + 30_000
    })
  );

  const result = await env.run();

  expect(result.status).toBe(1);
  const [sample] = env.samples();
  expect(sample).toMatchObject({
    stage: 'headers',
    category: 'timeout',
    ok: false
  });
  expect(sample.elapsed_ms).toBeGreaterThanOrEqual(4800);
  expect(sample.elapsed_ms).toBeLessThan(15_000);
  expect(
    JSON.parse(
      fs.readFileSync(path.join(env.state_dir, 'check-complete.json'), 'utf8')
    )
  ).toMatchObject({
    nonce: 'PRIVATE',
    ok: false,
    reason: 'health request timed out'
  });
  expect(JSON.stringify(sample)).not.toContain('PRIVATE');
  expect(env.alerts()).toEqual([]);
});

test('keeps one request when entropy fails and marks the missing correlation', async () => {
  const env = await fixture();

  const result = await env.run([
    '-c',
    `
import os, runpy, sys
def failing(size):
    raise OSError("PRIVATE")
os.urandom = failing
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")
`
  ]);

  expect(result.status, result.stderr).toBe(0);
  expect(env.headers).toEqual([[]]);
  expect(env.samples()).toMatchObject([{ link: null, ok: true }]);
});

test('separates a clock reversal from elapsed probe time', async () => {
  const env = await fixture();

  const result = await env.run([
    '-c',
    `
import runpy, sys, time
times = iter([50_000_000_000, 20_000_000_000])
time.time_ns = lambda: next(times, 20_000_000_000)
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")
`
  ]);

  expect(result.status, result.stderr).toBe(0);
  expect(env.samples()[0]).toMatchObject({ clock_changed: true, ok: true });
});

test.each(['link', 'hardlink', 'directory', 'file', 'archive'])(
  'refuses an unsafe watch journal %s while preserving the incident',
  async (unsafe) => {
    const env = await fixture();
    env.respond(503, '{}');
    const dir = path.dirname(env.journal);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(env.marker_dir, 'PRIVATE');
    fs.writeFileSync(target, 'private', { mode: 0o600 });
    if (unsafe === 'link') {
      fs.symlinkSync(target, env.journal);
    } else if (unsafe === 'hardlink') {
      fs.linkSync(target, env.journal);
    } else if (unsafe === 'directory') {
      fs.chmodSync(dir, 0o755);
    } else if (unsafe === 'archive') {
      fs.symlinkSync(target, env.journal + '.1');
      fs.writeFileSync(env.journal, Buffer.alloc(1 << 20), { mode: 0o600 });
    } else {
      fs.writeFileSync(env.journal, '');
      fs.chmodSync(env.journal, 0o644);
    }
    const before = fs.existsSync(env.journal) && fs.statSync(env.journal).size;

    const result = await env.run();

    expect(result.status, result.stderr).toBe(0);
    expect(env.state().failures).toBe(1);
    expect(fs.readFileSync(target, 'utf8')).toBe('private');
    expect(fs.existsSync(env.journal) && fs.statSync(env.journal).size).toBe(
      before
    );
  }
);

test('releases the watch lock before bounded diagnostic I/O and admits the next check', async () => {
  const env = await fixture();
  const start = Date.now();

  const result = await env.run([
    '-c',
    `
import fcntl, os, pathlib, runpy, sys, time
original = os.write
def write(fd, data):
    if b'"elapsed_ms"' in data:
        state = pathlib.Path(sys.argv[1])
        with (state / 'state.lock').open('ab') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            (state / 'released').touch()
        original(fd, b'{"partial":')
        time.sleep(20)
    return original(fd, data)
os.write = write
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")
`
  ]);
  const following = await env.run();

  expect(Date.now() - start).toBeLessThan(8000);
  expect(result.status, result.stderr).toBe(0);
  expect(following.status, following.stderr).toBe(0);
  expect(fs.existsSync(path.join(env.state_dir, 'released'))).toBe(true);
  expect(env.headers).toHaveLength(2);
  expect(env.headers[0]).not.toEqual(env.headers[1]);
  const lines = fs.readFileSync(env.journal, 'utf8').trim().split('\n');
  expect(lines[0]).toBe('{"partial":');
  expect(JSON.parse(lines[1])).toMatchObject({ ok: true });
});

test('retains the watch failure sequence and flanking successes across rotation for an hour', async () => {
  const env = await fixture();
  await env.run();
  const size = fs.statSync(env.journal).size;
  const start = 1_800_000_000_000;
  const dir = path.dirname(env.journal);

  const result = await env.run([
    '-c',
    `
import json, os, pathlib, runpy, sys
watch = runpy.run_path(sys.argv[1])
state = pathlib.Path(sys.argv[2])
file = state / 'diagnostics' / 'watch.jsonl'
sample = json.loads(file.read_bytes())
file.write_bytes(b'\\n' * ((1 << 20) - 2 * file.stat().st_size))
for i in range(245):
    moment = ${start} + 15000 * i
    failed = 1 <= i <= 3
    sample.update(start_ms=moment, end_ms=moment + 10, elapsed_ms=10,
                  ok=not failed, category="http" if failed else "ok", status=503 if failed else 200)
    watch["append_diagnostic"](state, sample)
`
  ]);

  expect(result.status, result.stderr).toBe(0);
  expect(size).toBeLessThanOrEqual(4096);
  info('health watch bytes per 15s', size);
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  const all = [env.journal + '.1', env.journal].flatMap((file) => {
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(file).size).toBeLessThanOrEqual(1 << 20);
    return fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  });
  expect(all).toHaveLength(245);
  expect(all.slice(0, 5).map((sample) => sample.ok)).toEqual([
    true,
    false,
    false,
    false,
    true
  ]);
  expect(all.at(-1).start_ms - all[4].start_ms).toBe(3600000);
});

/**
 * @param {Awaited<ReturnType<typeof fixture>>} env
 * @param {number} at
 * @param {number} [expected]
 */
async function checkAt(env, at, expected = 0) {
  const result = await env.run([
    '-c',
    `
import runpy, sys, time
time.time_ns = lambda: ${at} * 1_000_000
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")
`
  ]);
  expect(result.status, result.stderr).toBe(expected);
  return result;
}

/**
 * @param {Awaited<ReturnType<typeof fixture>>} env
 * @param {number} [at]
 */
async function openOutage(env, at = OPENED_AT) {
  env.respond(503, '{"ok":true}');
  const before = env.calls().length;
  await checkAt(env, at - 30_000);
  await checkAt(env, at - 15_000);
  expect(env.calls()).toHaveLength(before);
  await checkAt(env, at);
  expect(env.calls()).toHaveLength(before + 1);
  expect(env.calls().at(-1)).toContain('--silent');
}

test('pushes once after 120 seconds of confirmed outage and resets on the first recovery across starts', async () => {
  const env = await fixture();
  await checkAt(env, OPENED_AT - 45_000);
  await openOutage(env);
  expect(env.state().incident).toEqual({
    opened_at: OPENED_AT,
    notification_attempted_at: OPENED_AT,
    sustained_attempted_at: null
  });
  expect(env.pushes()).toHaveLength(0);

  for (const [seconds, pushes] of [
    [119, 0],
    [120, 1],
    [240, 1]
  ]) {
    await checkAt(env, OPENED_AT + seconds * 1000);
    expect(env.pushes()).toHaveLength(pushes);
  }
  expect(env.state().incident.sustained_attempted_at).toBe(OPENED_AT + 120_000);
  env.respond(200, '{"ok":true}');
  await checkAt(env, OPENED_AT + 250_000);
  await checkAt(env, OPENED_AT + 260_000);
  await openOutage(env, OPENED_AT + 300_000);
  env.respond(200, '{"ok":true}');
  await checkAt(env, OPENED_AT + 310_000);

  const outage = ['--channel', 'ops', '--severity', 'outage'];
  const label = ['-c', 'red', '-t', 'beads-ui 공유 서비스 장애'];
  const initial = [
    ...outage,
    '--silent',
    ...label,
    expect.stringContaining('HTTP 503')
  ];
  const sustained = [
    ...outage,
    ...label,
    expect.stringMatching(/120초[\s\S]*로그/)
  ];
  const recovery = [
    '--channel',
    'ops',
    '--severity',
    'recovery',
    '-c',
    'green',
    '-t',
    'beads-ui 공유 서비스 복구',
    expect.stringContaining('ok=true')
  ];
  expect(env.calls()).toEqual([
    initial,
    sustained,
    recovery,
    initial,
    recovery
  ]);
  expect(env.state()).toMatchObject({ failures: 0, incident: null });
});

test('sends only recovery for a healthy check exactly 120 seconds after opening', async () => {
  const env = await fixture();
  await openOutage(env);

  env.respond(200, '{"ok":true}');
  await checkAt(env, OPENED_AT + 120_000);

  expect(env.calls().map((args) => args[3])).toEqual(['outage', 'recovery']);
  expect(env.pushes()).toHaveLength(0);
});

test('keeps three short outages separate without a push', async () => {
  const env = await fixture();

  for (const at of [OPENED_AT, OPENED_AT + 180_000, OPENED_AT + 360_000]) {
    await openOutage(env, at);
    env.respond(200, '{"ok":true}');
    await checkAt(env, at + 60_000);
  }

  expect(env.pushes()).toHaveLength(0);
  expect(env.calls().map((args) => args[3])).toEqual([
    'outage',
    'recovery',
    'outage',
    'recovery',
    'outage',
    'recovery'
  ]);
});

test('measures from opening even when the clock runs backwards', async () => {
  const env = await fixture();
  await openOutage(env);

  await checkAt(env, OPENED_AT - 180_000);
  await checkAt(env, OPENED_AT + 119_999);
  expect(env.pushes()).toHaveLength(0);
  await checkAt(env, OPENED_AT + 120_000);

  expect(env.pushes()).toHaveLength(1);
});

test('defers the sustained push until a failure outside the planned restart', async () => {
  const env = await fixture();
  await openOutage(env);
  await holdDeployLocks(env.marker_dir, RUN_ID);
  env.markRestart({ started_at: OPENED_AT + 110_000 });

  await checkAt(env, OPENED_AT + 125_000);
  expect(env.calls()).toHaveLength(1);
  env.markRestart({ started_at: OPENED_AT + 110_000, result: 'ok' });
  await checkAt(env, OPENED_AT + 130_000);

  expect(env.pushes()).toHaveLength(1);
  expect(env.pushes()[0].at(-1)).toContain('130초');
});

test('isolates failed and healthy installation checks from an overdue outage', async () => {
  const env = await fixture();
  await openOutage(env);
  const before = env.state();
  fs.writeFileSync(
    path.join(env.state_dir, 'check-request.json'),
    JSON.stringify({
      version: VERSION,
      nonce: 'install',
      expires_at: OPENED_AT + 200_000
    })
  );

  await checkAt(env, OPENED_AT + 120_000, 1);
  env.respond(200, '{"ok":true}');
  await checkAt(env, OPENED_AT + 150_000);

  expect(env.state()).toEqual(before);
  expect(env.calls()).toHaveLength(1);
  expect(
    JSON.parse(
      fs.readFileSync(path.join(env.state_dir, 'check-complete.json'), 'utf8')
    )
  ).toMatchObject({ nonce: 'install', ok: true });
});

test('only reports recovery for an open incident written before sustained pushes', async () => {
  const env = await fixture();
  await openOutage(env);
  const state = env.state();
  delete state.incident.sustained_attempted_at;
  fs.writeFileSync(
    path.join(env.state_dir, 'incident.json'),
    JSON.stringify(state)
  );

  await checkAt(env, OPENED_AT + 300_000);
  env.respond(200, '{"ok":true}');
  await checkAt(env, OPENED_AT + 320_000);

  expect(env.calls().map((args) => args[3])).toEqual(['outage', 'recovery']);
  expect(env.pushes()).toHaveLength(0);
});

test.each([true, '0', 1.5])(
  'rejects corrupt sustained attempt time %j',
  async (value) => {
    const env = await fixture();
    await openOutage(env);
    const state = env.state();
    state.incident.sustained_attempted_at = value;
    fs.writeFileSync(
      path.join(env.state_dir, 'incident.json'),
      JSON.stringify(state)
    );

    const result = await checkAt(env, OPENED_AT + 120_000, 1);

    expect(result.stderr).toContain('invalid incident record');
    expect(env.state()).toEqual(state);
    expect(env.calls()).toHaveLength(1);
  }
);

test('claims one sustained push across simultaneous failing checks', async () => {
  const env = await fixture();
  await openOutage(env);

  await Promise.all([
    checkAt(env, OPENED_AT + 120_000),
    checkAt(env, OPENED_AT + 120_000)
  ]);

  expect(env.pushes()).toHaveLength(1);
  expect(env.calls()).toHaveLength(2);
});

test('withholds the sustained push when its attempt cannot be saved', async () => {
  const env = await fixture();
  await openOutage(env);
  fs.chmodSync(env.state_dir, 0o500);

  try {
    const result = await checkAt(env, OPENED_AT + 120_000, 1);

    expect(result.stderr).toContain('health watch');
    expect(env.calls()).toHaveLength(1);
    expect(env.state().incident.sustained_attempted_at).toBeNull();
  } finally {
    fs.chmodSync(env.state_dir, 0o700);
  }
});

test.each([
  ['exit 9', 'notification tool exited 9'],
  ['sleep 30', 'notification tool timed out after 10s']
])('does not retry a sustained push after %s', async (command, warning) => {
  const env = await fixture({
    discord_body: `case " $* " in *" --silent "*) exit 0 ;; esac\n${command}`
  });
  await openOutage(env);

  const result = await checkAt(env, OPENED_AT + 120_000);
  await checkAt(env, OPENED_AT + 300_000);

  expect(result.stderr).toContain(warning);
  expect(env.state().incident.sustained_attempted_at).toBe(OPENED_AT + 120_000);
  expect(env.pushes()).toHaveLength(1);
  expect(env.calls()).toHaveLength(2);
});

test.each([
  [302, '{"ok":true}'],
  [200, 'invalid json'],
  [200, '{"ok":1}'],
  [206, '{"ok":true}']
])('counts HTTP %s with body %s as a failed sample', async (code, body) => {
  const env = await fixture();
  env.respond(code, body);

  await env.run();

  expect(env.state()).toMatchObject({ failures: 1, incident: null });
});

test('counts a response that stalls after sending its headers as a failure', async () => {
  const env = await fixture();
  env.stall();
  const started = Date.now();

  const result = await env.run();

  expect(result.status, result.stderr).toBe(0);
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(env.state()).toMatchObject({ failures: 1, incident: null });
  expect(env.samples()).toMatchObject([
    { stage: 'body', category: 'timeout', ok: false }
  ]);
});

test('counts one failure when the deadline fires as the socket timeout is cleaned up', async () => {
  const env = await fixture();
  env.stall();
  const delayed_alarm = `
import runpy, signal, sys

# Let the real socket time out first, then deliver the alarm at cancellation.
def setitimer(which, seconds):
    if seconds == 0:
        signal.raise_signal(signal.SIGALRM)

signal.setitimer = setitimer
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")
`;

  const result = await env.run(['-c', delayed_alarm]);

  expect(result.status, result.stderr).toBe(0);
  expect(env.state()).toMatchObject({ failures: 1, incident: null });
  expect(env.alerts()).toEqual([]);
});

test.each([
  ['a different deployment', { owner: 'b'.repeat(32) }],
  ['worktree alignment', { owner: undefined }],
  ['an expired restart', { owner: RUN_ID, age: 91_000 }],
  ['a completed restart', { owner: RUN_ID, result: 'failed' }]
])(
  'counts failures during %s despite the shared lock',
  async (_label, options) => {
    const env = await fixture();
    env.respond(503, '{}');
    if (options.owner === undefined) {
      fs.writeFileSync(
        path.join(env.marker_dir, '.repo-ops-deploy.restart-owner.lock'),
        RUN_ID
      );
    }
    await holdDeployLocks(env.marker_dir, options.owner);
    env.markRestart({
      started_at: Date.now() - (options.age ?? 0),
      ...('result' in options ? { result: options.result } : {})
    });

    await env.run();

    expect(env.state()).toMatchObject({ failures: 1, incident: null });
  }
);

test('skips failed samples only while their restart still owns the lock', async () => {
  const env = await fixture();
  await env.run();
  env.respond(503, '{}');
  await holdDeployLocks(env.marker_dir, RUN_ID);
  const release = cleanup.pop();
  if (!release) {
    throw new Error('missing lock disposer');
  }

  env.markRestart();
  try {
    await env.run();
    await env.run();
    await env.run();
    expect(env.alerts()).toEqual([]);
  } finally {
    await release();
  }
  await env.run();

  expect(env.state()).toMatchObject({ failures: 1, incident: null });
});

test('keeps an open outage through planned failures and closes it on a healthy sample', async () => {
  const env = await fixture();
  env.respond(503, '{}');
  await env.run();
  await env.run();
  await env.run();
  await holdDeployLocks(env.marker_dir, RUN_ID);
  env.markRestart();

  await env.run();
  env.respond(200, '{"ok":true}');
  await env.run();

  expect(env.alerts()).toEqual([
    'beads-ui 공유 서비스 장애',
    'beads-ui 공유 서비스 복구'
  ]);
});

test('records a failed Discord attempt and does not send it again', async () => {
  const env = await fixture({ discord_body: 'exit 9' });
  env.respond(503, '{}');
  await env.run();
  await env.run();

  const result = await env.run();
  await env.run();

  expect(result.status).toBe(0);
  expect(result.stderr).toContain('notification tool exited 9');
  expect(env.alerts()).toEqual(['beads-ui 공유 서비스 장애']);
});

test('holds the alert when the incident cannot be saved', async () => {
  const env = await fixture();
  env.respond(503, '{}');
  await env.run();
  await env.run();
  fs.chmodSync(env.state_dir, 0o500);

  try {
    const result = await env.run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('health watch');
    expect(env.alerts()).toEqual([]);
    expect(env.state()).toMatchObject({ failures: 2, incident: null });
  } finally {
    fs.chmodSync(env.state_dir, 0o700);
  }
});

test('records a timed-out Discord attempt without holding later samples', async () => {
  const env = await fixture({ discord_body: 'sleep 30' });
  env.respond(503, '{}');
  await env.run();
  await env.run();

  const result = await env.run();
  await env.run();

  expect(result.status).toBe(0);
  expect(result.stderr).toContain('notification tool timed out after 10s');
  expect(env.alerts()).toEqual(['beads-ui 공유 서비스 장애']);
});
