/**
 * The restart marker the real `repo-ops/script/deploy` leaves behind, driven
 * end to end: stub `npm` and `bdui-shared` on `PATH`, and a real healthz server
 * whose runtime identity the script's own probe reads.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

// This file drives REAL child processes (git, a shell, node), so its wall time
// is process startup, not product work. Measured against the whole suite running
// in parallel, tests here reach ~4s — against a 5s default that is a coin flip,
// and the repo-ops verify gate is where the coin lands wrong. The assertions are
// unchanged; only the budget is sized for the load the suite actually creates.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const DEPLOY_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'repo-ops',
  'script',
  'deploy'
);
const INSTANCE_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_INSTANCE_ID = '99999999-8888-4777-8666-555555555555';
const PYTHON = execFileSync(
  'python3',
  ['-c', 'import sys; print(sys.executable)'],
  { encoding: 'utf8' }
).trim();

// Inherited Git config can redirect hook installation outside the fixture.
/** @type {NodeJS.ProcessEnv} */
const FIXTURE_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('GIT_CONFIG_')
    )
  ),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null'
};

/** @type {string} */
let root;
/** @type {string} */
let repo;
/** @type {string} */
let repo_realpath;
/** @type {string} */
let bin;
/** @type {string} */
let target_sha;
/** @type {string} */
let marker_path;
/** @type {string} */
let restart_snapshot_path;
/** @type {import('node:http').Server|null} */
let health_server;

/**
 * @param {string[]} args
 * @param {string} cwd
 */
function git(args, cwd) {
  return String(
    execFileSync('git', args, { cwd, encoding: 'utf8', env: FIXTURE_ENV })
  ).trim();
}

/**
 * @param {string} name
 * @param {string} body
 */
function installStub(name, body) {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, 'utf8');
  fs.chmodSync(file, 0o755);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-deploy-marker-'));
  repo = path.join(root, 'worktree');
  bin = path.join(root, 'bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  git(['init', '-q', '--initial-branch=main', '.'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test User'], repo);
  // The real repository ignores `.worktrees/`, which is why the marker the
  // script writes there never breaks its own tracked-clean readback.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n', 'utf8');
  git(['add', '.'], repo);
  git(['commit', '-qm', 'fixture'], repo);
  target_sha = git(['rev-parse', 'HEAD'], repo);
  repo_realpath = fs.realpathSync(repo);
  marker_path = path.join(repo, '.worktrees', '.repo-ops-deploy.restart.json');
  restart_snapshot_path = path.join(root, 'marker-at-restart.json');
  installStub('npm', 'exit 0');
  installStub('discord', 'exit 0');
  installStub(
    'python3',
    'case "${2-}" in */install-health-watch) exit 0 ;; esac\nexec "$BDUI_TEST_PYTHON" "$@"'
  );
  installStub(
    'bdui-shared',
    `cp "${marker_path}" "${restart_snapshot_path}" 2>/dev/null || true`
  );
  health_server = null;
});

afterEach(async () => {
  if (health_server) {
    await new Promise((resolve) => health_server?.close(() => resolve(null)));
    health_server = null;
  }
  removeTempDir(root);
});

/**
 * @param {string} instance_id
 */
function healthyBody(instance_id) {
  return {
    ok: true,
    checks: { bd: true, db: true },
    runtime: {
      source_sha: target_sha,
      source_repo: repo_realpath,
      instance_id
    },
    diagnostics: {
      bd: {
        version: '1.2.0-fork.1',
        producer_observations: {
          default: { format: 'bare', schema_version: null },
          envelope_opt_in: { format: 'envelope', schema_version: 2 }
        },
        consumer_supported_formats: ['bare', 'envelope_v2'],
        workspace_probe: { ok: true },
        active_protocol_failures: { workspace_count: 0, families: [] },
        error: null
      }
    }
  };
}

/**
 * @param {(index: number) => unknown} responder - Null answers 503.
 * @param {string} [authoring_sha]
 * @param {string} [resolve_version]
 * @param {string} [stalled_opening]
 * @returns {Promise<string>} The health URL to hand the script.
 */
async function startHealthServer(
  responder,
  authoring_sha = target_sha,
  resolve_version = 'resolve-v1',
  stalled_opening
) {
  let index = 0;
  const server = http.createServer(async (req, res) => {
    if (
      stalled_opening &&
      req.url?.startsWith(`/api/worker/${stalled_opening}-opening?`)
    ) {
      return;
    }
    if (req.url?.startsWith('/api/worker/authoring-opening?')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ version: 'authoring-v1', revision: authoring_sha })
      );
      return;
    }
    if (
      req.url?.startsWith(
        '/api/worker/resolve-opening?session=repo-ops-deploy-probe'
      )
    ) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ version: resolve_version, revision: target_sha })
      );
      return;
    }
    if (req.url === '/api/worker/human-wait/capabilities') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: 1, wait_kinds: ['response', 'fact'] }));
      return;
    }
    const body = await responder(index);
    index += 1;
    if (body === null) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(null));
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('health fixture server did not bind');
  }
  health_server = server;
  return `http://127.0.0.1:${address.port}/healthz`;
}

/**
 * The script must run asynchronously: a synchronous spawn would block this
 * process's event loop, leaving the fixture server unable to answer.
 *
 * @param {string} health_url
 * @param {{ attempts?: string, idle_ms?: string }} [options]
 * @returns {Promise<{ status: number|null, stdout: string, stderr: string }>}
 */
function runDeploy(health_url, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(DEPLOY_SCRIPT, [], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env: {
        ...FIXTURE_ENV,
        ...(options.idle_ms
          ? {
              REPO_OPS_DEPLOY_PROGRESS_FD: '3',
              REPO_OPS_DEPLOY_IDLE_MS: options.idle_ms
            }
          : {}),
        HOME: root,
        BDUI_TEST_PYTHON: PYTHON,
        PATH: `${bin}${path.delimiter}${FIXTURE_ENV.PATH}`,
        REPO_OPS_TARGET_SHA: target_sha,
        REPO_OPS_TARGET_BASE: 'main',
        REPO_OPS_REPO_ROOT: repo,
        REPO_OPS_HEALTH_ATTEMPTS: options.attempts ?? '3',
        REPO_OPS_HEALTH_POLL_SECONDS: '0',
        BDUI_DEPLOY_HEALTH_URL: health_url
      }
    });
    if (!child.stdout || !child.stderr) {
      throw new Error('deploy output pipes unavailable');
    }
    child.stdio[3]?.on('data', () => {});
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => out.push(String(chunk)));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => err.push(String(chunk)));
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout: out.join(''), stderr: err.join('') });
    });
  });
}

/**
 * @param {string} file
 */
function readMarker(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

describe('repo-ops/script/deploy restart marker', () => {
  test.each(['authoring', 'resolve'])(
    'preserves timeout status for a stalled %s opening',
    async (opening) => {
      const health_url = await startHealthServer(
        () => healthyBody(INSTANCE_ID),
        target_sha,
        'resolve-v1',
        opening
      );

      const result = await runDeploy(health_url, { idle_ms: '2500' });

      expect(result.status).toBe(124);
      expect(result.stderr).toContain(`${opening} opening readback failed`);
      expect(readMarker(marker_path).result).toBe('failed');
    }
  );

  test('keeps one idle deadline across unsuccessful health polls', async () => {
    const health_url = await startHealthServer(async (index) => {
      await new Promise((resolve) => setTimeout(resolve, 1150));
      return index === 0 ? null : healthyBody(INSTANCE_ID);
    });

    const result = await runDeploy(health_url, {
      attempts: '3',
      idle_ms: '2000'
    });

    expect(result.status).toBe(124);
    expect(result.stderr).toContain('idle_timeout');
    expect(readMarker(marker_path).result).toBe('failed');
  });

  test('accepts a slow matching service within the progress window on the first poll', async () => {
    const health_url = await startHealthServer(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
      return healthyBody(INSTANCE_ID);
    });

    const result = await runDeploy(health_url, {
      attempts: '1',
      idle_ms: '15000'
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readMarker(marker_path).instance_id).toBe(INSTANCE_ID);
  });

  test('refuses an authoring endpoint serving a different revision', async () => {
    const health_url = await startHealthServer(
      () => healthyBody(INSTANCE_ID),
      'b'.repeat(40)
    );

    const result = await runDeploy(health_url);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('authoring opening readback failed');
  });

  test('refuses a resolve endpoint that has the wrong version', async () => {
    const health_url = await startHealthServer(
      () => healthyBody(INSTANCE_ID),
      target_sha,
      'authoring-v1'
    );

    const result = await runDeploy(health_url);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('resolve opening readback failed');
  });

  test('writes the start marker before the restart returns', async () => {
    const health_url = await startHealthServer(() => healthyBody(INSTANCE_ID));

    const result = await runDeploy(health_url);

    expect(result.status).toBe(0);
    expect(readMarker(restart_snapshot_path)).toEqual({
      schema: 1,
      target_sha,
      target_base: 'main',
      started_at: expect.any(Number),
      restart_run_id: expect.stringMatching(/^[a-f0-9]{32}$/)
    });
  });

  test('records the observed instance on the success path', async () => {
    const health_url = await startHealthServer(() => healthyBody(INSTANCE_ID));

    const result = await runDeploy(health_url);

    expect(result.status).toBe(0);
    expect(readMarker(marker_path)).toMatchObject({
      schema: 1,
      target_sha,
      result: 'ok',
      instance_id: INSTANCE_ID
    });
  });

  test('records a failed health readback without an instance', async () => {
    const health_url = await startHealthServer(() => null);

    const result = await runDeploy(health_url, { attempts: '1' });

    expect(result.status).not.toBe(0);
    const marker = readMarker(marker_path);
    expect(marker.result).toBe('failed');
    expect(marker.instance_id).toBeUndefined();
  });

  test('records a failed marker when a runtime reports no instance id', async () => {
    const health_url = await startHealthServer(() => {
      const { runtime, ...rest } = healthyBody(INSTANCE_ID);
      return {
        ...rest,
        runtime: {
          source_sha: runtime.source_sha,
          source_repo: runtime.source_repo
        }
      };
    });

    const result = await runDeploy(health_url, { attempts: '1' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('runtime_identity_missing');
    const marker = readMarker(marker_path);
    expect(marker.result).toBe('failed');
    expect(marker.instance_id).toBeUndefined();
  });

  test('records a failed marker when a check after the certified health fails', async () => {
    const health_url = await startHealthServer(() => healthyBody(INSTANCE_ID));
    installStub('npm', `touch "${path.join(repo, 'leftover.txt')}"`);

    const result = await runDeploy(health_url);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('tracked-clean');
    const marker = readMarker(marker_path);
    expect(marker.result).toBe('failed');
    expect(marker.instance_id).toBeUndefined();
  });

  test('fails when the runtime identity changes mid poll', async () => {
    const health_url = await startHealthServer((index) => {
      if (index > 0) {
        return healthyBody(OTHER_INSTANCE_ID);
      }
      const body = healthyBody(INSTANCE_ID);
      body.diagnostics.bd.active_protocol_failures.workspace_count = 1;
      return body;
    });

    const result = await runDeploy(health_url);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('runtime_identity_changed');
    const marker = readMarker(marker_path);
    expect(marker.result).toBe('failed');
    expect(marker.instance_id).toBeUndefined();
  });
});
