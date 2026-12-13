import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

vi.setConfig({ testTimeout: 30_000 });

const WATCH = fileURLToPath(new URL('./health-watch', import.meta.url));
const RUN_ID = 'a'.repeat(32);
const VERSION = 'test-version';
/** @type {Array<() => Promise<void>>} */
const cleanup = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) {
    await dispose();
  }
});

/** @param {{ discord_body?: string }} [options] */
async function fixture(options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-health-watch-'));
  const state_dir = path.join(home, 'state');
  const marker_dir = path.join(home, 'worktrees');
  const delivery = path.join(home, 'discord.log');
  fs.mkdirSync(path.join(home, 'bin'));
  fs.mkdirSync(marker_dir);
  fs.writeFileSync(
    path.join(home, 'bin', 'discord'),
    `#!/bin/sh
printf '%s\\n' "$6" >> "$HOME/discord.log"
${options.discord_body ?? ''}
`,
    { mode: 0o700 }
  );
  let status = 200;
  let body = '{"ok":true,"runtime":{"source_sha":"older"}}';
  let stalled = false;
  const server = http.createServer((request, response) => {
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

  return {
    state_dir,
    marker_dir,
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
    alerts() {
      if (!fs.existsSync(delivery)) {
        return [];
      }
      return fs.readFileSync(delivery, 'utf8').trim().split('\n');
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

test('opens one outage and reports the first recovery across process starts', async () => {
  const env = await fixture();
  env.respond(503, '{"ok":true}');

  await env.run();
  await env.run();
  expect(env.alerts()).toEqual([]);
  await env.run();
  await env.run();
  env.respond(200, '{"ok":true}');
  await env.run();
  await env.run();

  expect(env.alerts()).toEqual([
    'beads-ui 공유 서비스 장애',
    'beads-ui 공유 서비스 복구'
  ]);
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
