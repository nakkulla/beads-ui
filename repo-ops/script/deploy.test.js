/**
 * The repo-ops deploy adapter (master spec §6.4/§14.1) driven as the Worker
 * drives it: the real script, the three protocol variables, and fake `npm` /
 * `bdui-shared` / health responses on `PATH`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  installHistoricalReviewResearch,
  requestCompareAudit,
  validateHistoricalReviewResearch,
  verifyHistoricalReviewResponse
} from '../../scripts/compare-review-evidence.js';
import { HISTORICAL_REVIEW_RANGE } from '../../server/worker/compare-review-evidence.js';
import { RECORD_DISCORD, opsCalls } from '../../test/ops-sender.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';

// Every test below runs the REAL deploy script, which spawns `git`, a shell,
// and the fake `npm`/`bdui-shared` binaries. One such run costs ~1s on an idle
// machine, and this file is one of 282 the suite runs in parallel — under that
// load the default 5s per-test budget is not patience, it is a coin flip. The
// assertions are unchanged; only the waiting is sized for the load the suite
// actually creates.
vi.setConfig({ testTimeout: 30_000 });

/**
 * How long a poll may wait for a REAL spawned process to reach an observable
 * state. Sized for a loaded machine; the poll returns the moment the predicate
 * holds, so an idle machine pays nothing for the headroom.
 */
const PROCESS_WAIT_MS = 15_000;

const ADAPTER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'deploy'
);
const STUB_INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const PYTHON = spawnSync(
  'python3',
  ['-c', 'import sys; print(sys.executable)'],
  {
    encoding: 'utf8'
  }
).stdout.trim();
/** @type {NodeJS.ProcessEnv} */
const FIXTURE_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null'
};
// Git's command-line overrides could send a fixture install to an attempt hook directory.
delete FIXTURE_ENV.GIT_CONFIG_COUNT;
delete FIXTURE_ENV.GIT_CONFIG_PARAMETERS;
delete FIXTURE_ENV.GIT_DIR;
delete FIXTURE_ENV.GIT_COMMON_DIR;
delete FIXTURE_ENV.GIT_WORK_TREE;

// Reuse executable launchers while keeping command bodies and logs per fixture.
// Executing a newly created script for every case is slow on macOS.
const TOOL_BIN = fs.mkdtempSync(
  path.join(os.tmpdir(), 'repo-ops-deploy-tools-')
);
const TOOL_LAUNCHER = path.join(TOOL_BIN, 'run-tool');
fs.writeFileSync(
  TOOL_LAUNCHER,
  '#!/bin/sh\nexec /bin/sh "$BDUI_TEST_TOOL_ROOT/${0##*/}" "$@"\n',
  { mode: 0o755 }
);

afterAll(() => {
  removeTempDir(TOOL_BIN);
});

/** @type {string[]} */
const created_roots = [];

afterEach(() => {
  while (created_roots.length > 0) {
    const root = created_roots.pop();
    if (root) {
      removeTempDir(root);
    }
  }
});

/**
 * @param {string} repo
 * @param {string[]} args
 */
function git(repo, ...args) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: FIXTURE_ENV
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return String(result.stdout || '').trim();
}

/**
 * A repo whose HEAD is a real commit, plus a fake bin directory whose `npm`,
 * `bdui-shared` and `node` stand in for the real ones. The fixture supplies
 * both runtime readbacks and an installed dotfiles compatibility checker.
 *
 * @param {{ health?: string, bd_body?: string, npm_body?: string, restart_body?: string, discord_body?: string, compat_output?: string, compat_exit?: number, watch_install_exit?: number }} [options]
 */
function fixture(options = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-deploy-'))
  );
  created_roots.push(root);
  const repo = path.join(root, 'worktree');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, 'package.json'), '{}\n', 'utf8');
  // The real repository ignores `.worktrees/`, which is why the shared lockfile
  // the script creates there never shows up in its tracked-clean readback.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n', 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  const sha = git(repo, 'rev-parse', 'HEAD');

  const log = path.join(root, 'calls.log');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(root, 'bd'),
    options.bd_body ??
      `#!/bin/sh
set -eu
case "$*" in
  'hooks install')
    hooks_dir="$(git config --path --get core.hooksPath)"
    case "$hooks_dir" in "$BDUI_TEST_TOOL_ROOT"/*) ;; *) exit 2 ;; esac
    mkdir -p "$hooks_dir"
    for hook in pre-commit pre-push; do
      printf '#!/bin/sh\nbd hooks run %s "$@"\n' "$hook" > "$hooks_dir/$hook"
      chmod +x "$hooks_dir/$hook"
    done
    ;;
  'hooks run '*) ;;
  *) exit 2 ;;
esac
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'npm'),
    `#!/bin/sh\nprintf 'npm %s\\n' "$*" >> "$CALL_LOG"\n${options.npm_body || ''}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'bdui-shared'),
    `#!/bin/sh\nprintf 'bdui-shared %s\\n' "$*" >> "$CALL_LOG"\n${options.restart_body || ''}\n`,
    'utf8'
  );
  const health = options.health ?? `ok ${STUB_INSTANCE_ID}`;
  fs.writeFileSync(
    path.join(root, 'node'),
    `#!/bin/sh
case "$1" in
  -p) exec "${process.execPath}" "$@" ;;
  */compare-review-evidence.js)
    printf 'review evidence %s\\n' "$2" >> "$CALL_LOG"
    if [ "$2" = readback ] && [ -f "$BDUI_TEST_TOOL_ROOT/fail-evidence-readback" ]; then exit 1; fi
    if [ "$2" = readback ] && [ "$#" = 8 ]; then
      printf '%s' "$6" > "$BDUI_TEST_TOOL_ROOT/readback-idle"
      if [ -f "$BDUI_TEST_TOOL_ROOT/stalled-audit" ]; then exit 124; fi
      printf '%s\\n' "$(($8 + 1))" "$(($8 + 2))" >&3
      printf '%s\\n' "$(($8 + 2))"
    fi
    test -d "$3"
    exit $?
    ;;
esac
if [ "$2" = "-" ] && [ "$#" = 4 ]; then
  printf 'node resolve\\n' >> "$CALL_LOG"
elif [ "$2" = "-" ]; then
  printf 'node authoring\\n' >> "$CALL_LOG"
  printf '%s' 'http://127.0.0.1:3000/api/worker/authoring-opening'
else
  printf 'node health\\n' >> "$CALL_LOG"
  if [ -f "$BDUI_TEST_TOOL_ROOT/current-health" ]; then
    cat "$BDUI_TEST_TOOL_ROOT/current-health"
  else
    printf '%s' '${health}'
  fi
fi
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'python3'),
    `#!/bin/sh
case "${'$'}{2-}" in
  */install-health-watch)
    printf 'install health-watch %s\\n' "$3" >> "$CALL_LOG"
    exit ${options.watch_install_exit ?? 0}
    ;;
esac
exec "$BDUI_TEST_PYTHON" "$@"
`,
    'utf8'
  );
  for (const name of ['bd', 'npm', 'bdui-shared', 'node', 'python3']) {
    fs.symlinkSync(TOOL_LAUNCHER, path.join(bin, name));
  }
  // `HOME/bin/discord` is the installed notification tool the script calls; the
  // fake logs instead, so a warning never reaches the real channel.
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'discord'),
    `#!/bin/sh\n${RECORD_DISCORD}\nprintf 'discord %s\\n' "$1 $2" >> "$CALL_LOG"\n${options.discord_body || ''}\n`,
    'utf8'
  );
  fs.symlinkSync(TOOL_LAUNCHER, path.join(home, 'bin', 'discord'));
  const workflow = path.join(home, '.codex', 'skills', 'workflow');
  fs.mkdirSync(workflow, { recursive: true });
  const dotfiles = path.join(home, '.codex');
  git(dotfiles, 'init', '-q', '--initial-branch=main');
  git(
    dotfiles,
    '-c',
    'user.email=test@example.com',
    '-c',
    'user.name=Test User',
    'commit',
    '-qm',
    'fixture',
    '--allow-empty'
  );
  fs.mkdirSync(path.join(dotfiles, 'scripts'));
  fs.writeFileSync(
    path.join(dotfiles, 'scripts', 'check-authoring-compat.py'),
    'import os\nassert os.environ["REPO_OPS_BEADS_UI_AUTHORING_URL"].endswith("/api/worker/authoring-opening")\n' +
      (options.compat_output
        ? `print(${JSON.stringify(options.compat_output)})\n`
        : '') +
      `raise SystemExit(${options.compat_exit ?? 0})\n`
  );

  return { root, repo, sha, bin, log, home };
}

/** @param {string} home */
function researchDir(home) {
  return path.join(home, '.local', 'share', 'beads-ui-research', 'UI-qjiq');
}

function sharedReviewFixture() {
  const env = fixture();
  const repo = path.join(env.repo, '.worktrees', '.repo-ops-deploy');
  git(env.repo, 'worktree', 'add', '--detach', repo, env.sha);
  const agents = path.join(env.home, 'Library', 'LaunchAgents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(
    path.join(agents, 'com.beads-ui.server.plist'),
    `<plist version="1.0"><dict>
<key>Label</key><string>com.beads-ui.server</string>
<key>EnvironmentVariables</key><dict><key>BDUI_REPO_DIR</key><string>${repo}</string></dict>
</dict></plist>`
  );
  return { env, repo };
}

/**
 * Leave the checkpoint a deployment killed during its comparison would leave.
 *
 * @param {ReturnType<typeof fixture>} env
 * @param {string} instance
 */
function interruptedReadback(env, instance) {
  fs.mkdirSync(path.join(env.repo, '.worktrees'), { recursive: true });
  fs.writeFileSync(
    path.join(env.repo, '.worktrees', '.repo-ops-deploy.restart.json'),
    JSON.stringify({
      schema: 1,
      target_sha: env.sha,
      target_base: 'main',
      started_at: 1,
      review_evidence_instance: instance
    })
  );
}

// Every file whose change must bring the comparison readback back.
const COMPARISON_FILES = [
  'app/utils/compare-problem-criteria.js',
  'scripts/compare-review-evidence.js',
  'server/worker/compare-projection.js',
  'server/worker/compare-review-evidence.js',
  'server/worker/state-paths.js',
  'server/ws/compare-handlers.js'
];

/**
 * A shared deployment whose comparison already succeeded once, with the call
 * log cleared so a test sees only the next run.
 */
function comparedDeployment() {
  const { env, repo } = sharedReviewFixture();
  const research = researchDir(env.home);
  fs.mkdirSync(research, { recursive: true });
  for (const name of ['audit-44.md', 'evidence-44.json', 'compare-670.json']) {
    fs.writeFileSync(path.join(research, name), name);
  }
  const first = run(env, { root: repo, cwd: repo });
  expect(first.status, first.stderr).toBe(0);
  expect(calls(env)).toContain('review evidence readback');
  fs.rmSync(env.log);
  return { env, repo };
}

/**
 * @param {string} repo
 * @param {string} file
 */
function commitTo(repo, file) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), 'changed\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', `change ${file}`);
  return git(repo, 'rev-parse', 'HEAD');
}

/** @param {ReturnType<typeof fixture>} env */
function readbackRecordFile(env) {
  return path.join(
    env.repo,
    '.worktrees',
    '.repo-ops-deploy.review-readback.json'
  );
}

/** @param {ReturnType<typeof fixture>} env */
function readbackRecord(env) {
  return JSON.parse(fs.readFileSync(readbackRecordFile(env), 'utf8'));
}

function reviewFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-research-'));
  created_roots.push(root);
  const repo = path.join(root, 'repo');
  const sha = 'a'.repeat(40);
  const id = 'UI-example';
  const range = HISTORICAL_REVIEW_RANGE;
  const row = {
    id,
    root: repo,
    first_anchor: sha,
    first_verdict: 'APPROVE',
    reviewer: 'neon',
    first_comment: 'first-comment',
    work_report: 'work-report',
    attempt_ids: ['attempt-1'],
    stats: `r1:b0/m0:APPROVE@${sha}`,
    receipt: null
  };
  const audit = [
    '| id | reviewer | verdict | sha | comment | report |',
    '| --- | --- | --- | --- | --- | --- |',
    `| ${id} | neon | APPROVE | \`${sha}\` | first-comment | work-report |`
  ].join('\n');
  const reference = {
    version: 1,
    range,
    recent_since: 1796310000000,
    tasks: [
      {
        root_dir: repo,
        id,
        started_at: range.since,
        finished_at: range.since,
        route: 'spec_backed',
        reviewer: '리뷰어 미확인',
        attempt_ids: ['attempt-1'],
        review: {
          round: 1,
          blocking: 0,
          minor: 0,
          anchor: sha,
          verdict: 'APPROVE'
        }
      }
    ]
  };
  const sources = {
    'audit-44.md': audit,
    'evidence-44.json': JSON.stringify({
      version: 1,
      as_of: range.until,
      rows: [row]
    }),
    'compare-670.json': JSON.stringify(reference)
  };
  /** @param {string} contents */
  const hash = (contents) =>
    createHash('sha256').update(contents).digest('hex');
  const hashes = {
    'audit-44.md': hash(sources['audit-44.md']),
    'evidence-44.json': hash(sources['evidence-44.json']),
    'compare-670.json': hash(sources['compare-670.json'])
  };
  for (const [name, contents] of Object.entries(sources)) {
    fs.writeFileSync(path.join(root, name), contents, { mode: 0o600 });
  }
  const file = path.join(root, 'state', 'evidence.json');
  const validate = () =>
    validateHistoricalReviewResearch(root, {
      hashes,
      tasks: 1,
      rows: 1,
      recent: 0
    });
  const install = () =>
    installHistoricalReviewResearch(validate(), [repo], () => file);
  return { root, repo, id, file, validate, install };
}

async function auditServer() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => resolve(null));
  });
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  return { server, url: `http://127.0.0.1:${address.port}` };
}

describe('historical reviewer deployment', () => {
  test('stops a silent comparison at the remaining idle deadline', async () => {
    const { server, url } = await auditServer();
    const progress = {
      idle_ms: 30000,
      deadline: Number(process.hrtime.bigint() / 1000000n) + 500,
      advance: vi.fn()
    };
    const start = Date.now();
    try {
      const reply = requestCompareAudit(url, progress);

      await expect(reply).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(Date.now() - start).toBeLessThan(1800);
      expect(progress.advance).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  }, 5000);

  test('rejects a late snapshot even when the idle timer has not run yet', async () => {
    const { server, url } = await auditServer();
    const progress = {
      idle_ms: 10000,
      deadline: Number(process.hrtime.bigint() / 1000000n) + 10000,
      advance: vi.fn()
    };
    server.on('connection', (socket) => {
      socket.once('message', (data) => {
        const { id } = JSON.parse(data.toString());
        progress.deadline = 0;
        socket.send(
          JSON.stringify({
            id,
            ok: true,
            type: 'compare-snapshot',
            payload: { tasks: [] }
          })
        );
      });
    });
    try {
      const reply = requestCompareAudit(url, progress);

      await expect(reply).rejects.toThrow('timed out');
      expect(progress.advance).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  test('extends a slow audit only for new completions and still waits for the snapshot', async () => {
    const { server, url } = await auditServer();
    const advance = vi.fn();
    server.on('connection', (socket) => {
      socket.once('message', async (data) => {
        const { id, payload } = JSON.parse(data.toString());
        if (!payload.historical_review_progress) {
          socket.close();
          return;
        }
        for (const completed of [1, 1, 0, 2]) {
          if (completed > 0) {
            await delay(600);
          }
          socket.send(
            JSON.stringify({
              id,
              type: 'compare-progress',
              ok: true,
              payload: { completed }
            })
          );
        }
        socket.send(
          JSON.stringify({
            id,
            ok: true,
            type: 'compare-snapshot',
            payload: { tasks: [] }
          })
        );
      });
    });
    try {
      const reply = await requestCompareAudit(url, {
        idle_ms: 1650,
        deadline: Number(process.hrtime.bigint() / 1000000n) + 1650,
        advance
      });

      expect(reply).toEqual({ tasks: [] });
      expect(advance).toHaveBeenCalledTimes(2);
    } finally {
      server.close();
    }
  });

  test('installs the verified rows atomically and leaves the same input intact on retry', () => {
    const env = reviewFixture();

    const first = env.install();
    const inode = fs.statSync(env.file).ino;
    const repeated = env.install();

    expect([first, repeated, fs.statSync(env.file).ino]).toEqual([1, 0, inode]);
    const installed = JSON.parse(fs.readFileSync(env.file, 'utf8'));
    expect(installed.rows).toEqual([
      {
        bead_id: env.id,
        attempt_ids: ['attempt-1'],
        reviewer: 'neon',
        anchor: 'a'.repeat(40),
        verdict: 'APPROVE',
        stats: `r1:b0/m0:APPROVE@${'a'.repeat(40)}`,
        receipt: null
      }
    ]);
  });

  test('retains the installed input when the source digest changes', () => {
    const env = reviewFixture();
    env.install();
    const original = fs.readFileSync(env.file);
    fs.appendFileSync(path.join(env.root, 'audit-44.md'), '\n');

    expect(env.install).toThrow('audit-44.md: digest_mismatch');

    expect(fs.readFileSync(env.file)).toEqual(original);
  });

  test('rejects a pinned source whose audit describes another reviewer', () => {
    const env = reviewFixture();
    const filename = path.join(env.root, 'audit-44.md');
    fs.writeFileSync(
      filename,
      fs.readFileSync(filename, 'utf8').replace('neon', 'opus')
    );
    const hashes = {
      'audit-44.md': '',
      'evidence-44.json': '',
      'compare-670.json': ''
    };
    for (const name of /** @type {Array<keyof typeof hashes>} */ (
      Object.keys(hashes)
    )) {
      hashes[name] = createHash('sha256')
        .update(fs.readFileSync(path.join(env.root, name)))
        .digest('hex');
    }

    expect(() =>
      validateHistoricalReviewResearch(env.root, {
        hashes,
        tasks: 1,
        rows: 1,
        recent: 0
      })
    ).toThrow('research sources disagree at row 1');
  });

  test('checks the restored reviewer against the actual response row', () => {
    const env = reviewFixture();
    const rows = env.validate();
    const audit = {
      preserved: true,
      rows: [{ key: rows[0].key, result: 'applied' }]
    };
    const task = {
      root_dir: env.repo,
      bead_id: env.id,
      reviewer: 'neon',
      reviewer_source: 'historical_evidence'
    };

    const result = verifyHistoricalReviewResponse(rows, {
      warnings: ['preset_store_unreadable', 'workspace_snapshot_incomplete'],
      tasks: [task],
      historical_review_audit: audit
    });

    expect(result).toEqual({ applied: 1, exclusions: [] });
  });

  test('rejects a snapshot that could not refresh the evidence workspace', () => {
    const env = reviewFixture();
    const rows = env.validate();
    const snapshot = {
      warnings: ['workspace_snapshot_incomplete'],
      tasks: [],
      historical_review_audit: {
        preserved: true,
        rows: [{ key: rows[0].key, result: 'workspace_snapshot_incomplete' }]
      }
    };

    expect(() => verifyHistoricalReviewResponse(rows, snapshot)).toThrow(
      'comparison disagrees with evidence row 1'
    );
  });

  test('rejects a readback that omitted a verified evidence row', () => {
    const env = reviewFixture();
    const rows = env.validate();
    const snapshot = {
      warnings: [],
      tasks: [],
      historical_review_audit: { preserved: true, rows: [] }
    };

    expect(() => verifyHistoricalReviewResponse(rows, snapshot)).toThrow(
      'comparison audit missing'
    );
  });

  test('finishes with one warning when the comparison readback times out', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });
    fs.writeFileSync(path.join(env.root, 'stalled-audit'), '');

    const result = run(env, {
      root: repo,
      cwd: repo,
      progress: {
        REPO_OPS_DEPLOY_PROGRESS_FD: '3',
        REPO_OPS_DEPLOY_IDLE_MS: '600000'
      }
    });

    const reported = result.output[3].trim().split('\n').map(Number);
    expect(result.status, result.stderr).toBe(0);
    expect(
      result.stderr
        .split('\n')
        .filter((line) => line.startsWith('repo-ops deploy: warn:'))
    ).toEqual([
      'repo-ops deploy: warn: review_readback: historical reviewer evidence readback timed out'
    ]);
    expect(calls(env).slice(-4)).toEqual([
      'node authoring',
      'node resolve',
      'install health-watch http://127.0.0.1:3000/healthz',
      'discord --channel ops'
    ]);
    expect(reported).toEqual([...reported].sort((x, y) => x - y));
    expect(new Set(reported).size).toBe(reported.length);
  });

  test('cuts the comparison readback idle window to ninety seconds', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });

    const result = run(env, {
      root: repo,
      cwd: repo,
      progress: {
        REPO_OPS_DEPLOY_PROGRESS_FD: '3',
        REPO_OPS_DEPLOY_IDLE_MS: '600000'
      }
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(env.root, 'readback-idle'), 'utf8')).toBe(
      '90000'
    );
  });

  test('fails when the restarted runtime omits its instance identity', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });
    fs.writeFileSync(path.join(env.root, 'current-health'), 'ok');

    const result = run(env, { root: repo, cwd: repo });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'runtime health readback failed: runtime_identity_missing'
    );
    expect(calls(env)).not.toContain('review evidence readback');
  });

  test('refuses to restart when a readback retry lost its checkpoint', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });

    const result = run(env, {
      root: repo,
      cwd: repo,
      progress: { BDUI_DEPLOY_READBACK_INSTANCE: STUB_INSTANCE_ID }
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('readback checkpoint changed');
    expect(calls(env)).not.toContain('bdui-shared restart');
  });

  test('continues the deploy sequence after the audit reports completed work', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });

    const result = run(env, {
      root: repo,
      cwd: repo,
      progress: {
        REPO_OPS_DEPLOY_PROGRESS_FD: '3',
        REPO_OPS_DEPLOY_IDLE_MS: '600000'
      }
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output[3]).toBe(
      Array.from({ length: 14 }, (_, i) => `${i + 1}\n`).join('')
    );
  });

  test('runs evidence installation before restart and readback after service health', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });

    const result = run(env, { root: repo, cwd: repo });

    expect(result.status).toBe(0);
    expect(calls(env)).toEqual([
      'npm ci',
      'review evidence install',
      'npm run build',
      'bdui-shared restart',
      'node health',
      'review evidence readback',
      'node authoring',
      'node resolve',
      'install health-watch http://127.0.0.1:3000/healthz'
    ]);
  });

  test('finishes with one warning when the comparison readback fails', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });
    fs.writeFileSync(path.join(env.root, 'fail-evidence-readback'), '');

    const result = run(env, { root: repo, cwd: repo });

    expect(result.status, result.stderr).toBe(0);
    expect(
      result.stderr
        .split('\n')
        .filter((line) => line.startsWith('repo-ops deploy: warn:'))
    ).toEqual([
      'repo-ops deploy: warn: review_readback: historical reviewer evidence readback exited 1'
    ]);
    expect(calls(env).slice(-5)).toEqual([
      'review evidence readback',
      'node authoring',
      'node resolve',
      'install health-watch http://127.0.0.1:3000/healthz',
      'discord --channel ops'
    ]);
  });

  test('resumes an interrupted evidence readback on the same healthy instance', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });
    interruptedReadback(env, STUB_INSTANCE_ID);

    const resumed = run(env, { root: repo, cwd: repo });

    expect(resumed.status, resumed.stderr).toBe(0);
    expect(calls(env)).toEqual([
      'node health',
      'review evidence check-installed',
      'review evidence readback',
      'node authoring',
      'node resolve',
      'install health-watch http://127.0.0.1:3000/healthz'
    ]);
  });

  test('skips the comparison readback when only unrelated files changed', () => {
    const { env, repo } = comparedDeployment();
    const sha = commitTo(repo, 'server/app.js');

    const result = run(env, { root: repo, cwd: repo, sha });

    expect(result.status, result.stderr).toBe(0);
    expect(calls(env)).not.toContain('review evidence readback');
    expect(result.stdout).toContain(
      `repo-ops deploy: review evidence readback skipped: no comparison change since ${env.sha}`
    );
    expect(result.stderr).not.toContain('review_readback');
  });

  test.each(COMPARISON_FILES)('compares again after %s changed', (file) => {
    const { env, repo } = comparedDeployment();
    const sha = commitTo(repo, file);

    const result = run(env, { root: repo, cwd: repo, sha });

    expect(result.status, result.stderr).toBe(0);
    expect(calls(env)).toContain('review evidence readback');
    expect(readbackRecord(env).target_sha).toBe(sha);
  });

  test('compares again after the pinned research changed', () => {
    const { env, repo } = comparedDeployment();
    fs.writeFileSync(
      path.join(researchDir(env.home), 'evidence-44.json'),
      'changed'
    );

    const result = run(env, { root: repo, cwd: repo });

    expect(result.status, result.stderr).toBe(0);
    expect(calls(env)).toContain('review evidence readback');
  });

  test('keeps the last successful comparison when a later one fails', () => {
    const { env, repo } = comparedDeployment();
    const before = readbackRecord(env);
    const sha = commitTo(repo, COMPARISON_FILES[0]);
    fs.writeFileSync(path.join(env.root, 'fail-evidence-readback'), '');

    const result = run(env, { root: repo, cwd: repo, sha });

    expect(result.status, result.stderr).toBe(0);
    expect(calls(env)).toContain('review evidence readback');
    expect(readbackRecord(env)).toEqual(before);
  });

  test('keeps the last successful comparison when a later one times out', () => {
    const { env, repo } = comparedDeployment();
    const before = readbackRecord(env);
    const sha = commitTo(repo, COMPARISON_FILES[0]);
    fs.writeFileSync(path.join(env.root, 'stalled-audit'), '');

    const result = run(env, {
      root: repo,
      cwd: repo,
      sha,
      progress: {
        REPO_OPS_DEPLOY_PROGRESS_FD: '3',
        REPO_OPS_DEPLOY_IDLE_MS: '600000'
      }
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('evidence readback timed out');
    expect(readbackRecord(env)).toEqual(before);
  });

  test.each([
    ['cut short', () => '{"schema": 1, "target_sha"'],
    [
      'of another schema type',
      (/** @type {object} */ record) =>
        JSON.stringify({ ...record, schema: true })
    ]
  ])('compares again when the success record is %s', (_name, damage) => {
    const { env, repo } = comparedDeployment();
    fs.writeFileSync(readbackRecordFile(env), damage(readbackRecord(env)));

    const result = run(env, { root: repo, cwd: repo });

    expect(result.status, result.stderr).toBe(0);
    expect(calls(env)).toContain('review evidence readback');
  });

  test('compares again when the last comparison is not an ancestor', () => {
    const { env, repo } = comparedDeployment();
    const compared = commitTo(repo, 'server/app.js');
    fs.writeFileSync(
      readbackRecordFile(env),
      JSON.stringify({ ...readbackRecord(env), target_sha: compared })
    );
    git(repo, 'checkout', '-q', '--detach', env.sha);

    const result = run(env, { root: repo, cwd: repo });

    expect(result.status, result.stderr).toBe(0);
    expect(calls(env)).toContain('review evidence readback');
  });

  test('resumes an interrupted readback even when no comparison file changed', () => {
    const { env, repo } = comparedDeployment();
    interruptedReadback(env, STUB_INSTANCE_ID);

    const resumed = run(env, { root: repo, cwd: repo });

    expect(resumed.status, resumed.stderr).toBe(0);
    expect(calls(env)).not.toContain('bdui-shared restart');
    expect(calls(env)).toContain('review evidence readback');
  });

  test('restarts after a different runtime takes over an interrupted readback', () => {
    const { env, repo } = sharedReviewFixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });
    interruptedReadback(env, 'other-instance');

    const restarted = run(env, { root: repo, cwd: repo });

    expect(restarted.status, restarted.stderr).toBe(0);
    expect(calls(env)).toContain('bdui-shared restart');
  });

  test('stops before restart when the registered shared service has no research directory', () => {
    const { env, repo } = sharedReviewFixture();

    const result = run(env, { root: repo, cwd: repo });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'historical reviewer evidence preparation failed'
    );
    expect(calls(env)).toEqual(['npm ci', 'review evidence install']);
  });

  test('leaves supplied research alone in a general installation', () => {
    const env = fixture();
    fs.mkdirSync(researchDir(env.home), { recursive: true });

    const result = run(env);

    expect(result.status).toBe(0);
    expect(calls(env)).not.toContain('review evidence install');
  });
});

/**
 * @param {ReturnType<typeof fixture>} env
 * @param {{ sha?: string, root?: string, cwd?: string, attempts?: string, notify_seconds?: string, detached?: boolean, progress?: Record<string,string> }} [overrides]
 */
function run(env, overrides = {}) {
  return spawnSync(ADAPTER, [], {
    cwd: overrides.cwd || env.repo,
    detached: overrides.detached ?? true,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: {
      ...FIXTURE_ENV,
      ...overrides.progress,
      PATH: `${env.bin}${path.delimiter}${process.env.PATH}`,
      HOME: env.home,
      CALL_LOG: env.log,
      BDUI_TEST_TOOL_ROOT: env.root,
      BDUI_TEST_PYTHON: PYTHON,
      REPO_OPS_TARGET_SHA: overrides.sha || env.sha,
      REPO_OPS_TARGET_BASE: 'main',
      REPO_OPS_REPO_ROOT: overrides.root || env.repo,
      REPO_OPS_HEALTH_ATTEMPTS: overrides.attempts || '1',
      REPO_OPS_DEPLOY_NOTIFY_SECONDS: overrides.notify_seconds || '10',
      REPO_OPS_HEALTH_POLL_SECONDS: '0',
      BDUI_DEPLOY_HEALTH_URL: 'http://127.0.0.1:3000/healthz'
    }
  });
}

/**
 * @param {ReturnType<typeof fixture>} env
 * @param {Record<string, string>} [extra_env]
 */
function runAsync(env, extra_env = {}) {
  return spawn(ADAPTER, [], {
    cwd: env.repo,
    detached: true,
    env: {
      ...FIXTURE_ENV,
      PATH: `${env.bin}${path.delimiter}${process.env.PATH}`,
      HOME: env.home,
      CALL_LOG: env.log,
      BDUI_TEST_TOOL_ROOT: env.root,
      BDUI_TEST_PYTHON: PYTHON,
      REPO_OPS_TARGET_SHA: env.sha,
      REPO_OPS_TARGET_BASE: 'main',
      REPO_OPS_REPO_ROOT: env.repo,
      REPO_OPS_HEALTH_ATTEMPTS: '1',
      REPO_OPS_HEALTH_POLL_SECONDS: '0',
      BDUI_DEPLOY_HEALTH_URL: 'http://127.0.0.1:3000/healthz',
      ...extra_env
    },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe']
  });
}

/** @param {import('node:child_process').ChildProcess} child */
function exited(child) {
  return new Promise((resolve) => child.once('exit', resolve));
}

/**
 * @param {() => boolean} predicate
 * @param {number} [timeout_ms]
 */
async function waitFor(predicate, timeout_ms = PROCESS_WAIT_MS) {
  const deadline = Date.now() + timeout_ms;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  if (predicate()) {
    return;
  }
  throw new Error('condition_not_observed');
}

/**
 * @param {ReturnType<typeof fixture>} env
 */
function calls(env) {
  if (!fs.existsSync(env.log)) {
    return [];
  }
  return fs.readFileSync(env.log, 'utf8').trim().split('\n').filter(Boolean);
}

describe('repo-ops/script/deploy', () => {
  test('rejects a non-decimal idle limit before any deploy action', () => {
    const env = fixture();

    const result = run(env, {
      progress: {
        REPO_OPS_DEPLOY_PROGRESS_FD: '3',
        REPO_OPS_DEPLOY_IDLE_MS: '+600000'
      }
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalid deploy progress channel');
    expect(calls(env)).toEqual([]);
  });

  test('counts lock acquisition and finished deploy steps without counting failed polls or leaking the channel', () => {
    const check = `if env | grep -Eq '^REPO_OPS_DEPLOY_(PROGRESS_FD|IDLE_MS)='; then exit 3; fi
if (printf '999\\n' >&3) 2>/dev/null; then exit 4; fi
exit 0`;
    const env = fixture({
      npm_body: check,
      restart_body: check,
      health: 'unreachable'
    });

    const result = run(env, {
      attempts: '3',
      progress: {
        REPO_OPS_DEPLOY_PROGRESS_FD: '3',
        REPO_OPS_DEPLOY_IDLE_MS: '600000'
      }
    });

    expect(result.output[3]).toBe('1\n2\n3\n4\n5\n');
    expect(calls(env).filter((line) => line === 'node health')).toHaveLength(3);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'runtime health readback failed: unreachable'
    );
  });

  test('handles different clock origins when checking the restarted service', () => {
    const env = fixture();
    fs.writeFileSync(
      path.join(env.root, 'python3'),
      `#!/bin/sh
if [ "${'$'}{2-}" = "-c" ]; then
  script=$3
  shift 3
  exec "$BDUI_TEST_PYTHON" -I -c "import time; time.monotonic_ns = lambda: -1000000000000; $script" "$@"
fi
exec "$BDUI_TEST_PYTHON" "$@"
`
    );
    fs.writeFileSync(
      path.join(env.root, 'node'),
      `#!/bin/sh
if [ "$1" = "--input-type=module" ] && [ "$2" = "-e" ]; then
  export REPO_OPS_HEALTH_URL=http://127.0.0.1:1/healthz
fi
exec "${process.execPath}" "$@"
`
    );

    const result = run(env, {
      progress: {
        REPO_OPS_DEPLOY_PROGRESS_FD: '3',
        REPO_OPS_DEPLOY_IDLE_MS: '600000'
      }
    });

    expect(result.stderr).toContain(
      'runtime health readback failed: unreachable'
    );
  });

  test('reports the locked deploy stages in order', () => {
    const env = fixture();

    const result = run(env);

    expect(result.stdout.match(/^repo-ops deploy: step .*$/gm)).toEqual([
      'repo-ops deploy: step 1/6: 의존성 설치',
      'repo-ops deploy: step 2/6: 번들 생성',
      'repo-ops deploy: step 3/6: Git 훅 설치',
      'repo-ops deploy: step 4/6: 서비스 재시작',
      'repo-ops deploy: step 5/6: 상태 확인',
      'repo-ops deploy: step 6/6: 서비스 감시 설치·확인'
    ]);
  });

  test('stops reporting steps when the restart fails', () => {
    const env = fixture({ restart_body: 'exit 2' });

    const result = run(env);

    expect(result.stdout.match(/^repo-ops deploy: step .*$/gm)?.at(-1)).toBe(
      'repo-ops deploy: step 4/6: 서비스 재시작'
    );
  });

  test('installs the health watch with the verified address after readback', () => {
    const env = fixture();

    const result = run(env);

    expect(result.status).toBe(0);
    expect(calls(env)).toEqual([
      'npm ci',
      'npm run build',
      'bdui-shared restart',
      'node health',
      'node authoring',
      'node resolve',
      'install health-watch http://127.0.0.1:3000/healthz'
    ]);
    expect(result.stdout).toContain('repo-ops deploy ok');
  });

  test('replays the same SHA idempotently', () => {
    const env = fixture();

    const first = run(env);
    const second = run(env);

    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(git(env.repo, 'status', '--porcelain')).toBe('');
    expect(
      git(env.repo, 'config', '--local', '--get-all', 'core.hooksPath')
    ).toBe(path.join(fs.realpathSync(env.repo), '.git', 'beads-hooks'));
  });

  test('connects the main checkout and a linked worktree to the same bd hooks', () => {
    const env = fixture();
    const linked = path.join(env.root, 'deploy worktree');
    git(env.repo, 'worktree', 'add', '--detach', linked);
    const hooks_dir = path.join(
      fs.realpathSync(env.repo),
      '.git',
      'beads-hooks'
    );

    const result = run(env, { root: linked, cwd: linked });

    expect(result.status, result.stderr).toBe(0);
    for (const repo of [env.repo, linked]) {
      expect(git(repo, 'config', '--get', 'core.hooksPath')).toBe(hooks_dir);
    }
    for (const name of ['pre-commit', 'pre-push']) {
      const shim = path.join(hooks_dir, name);
      expect(fs.statSync(shim).mode & 0o111).toBeTruthy();
      expect(fs.readFileSync(shim, 'utf8')).toContain(`bd hooks run ${name}`);
    }
  });

  test('keeps the prior hook setting when bd installs no shims', () => {
    const env = fixture({ bd_body: '#!/bin/sh\nexit 0\n' });
    const config = path.join(env.repo, '.git', 'config');
    fs.appendFileSync(config, '\n[core]\n\thooksPath = .git/hooks\n');

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing or invalid bd hook:');
    expect(git(env.repo, 'config', '--get', 'core.hooksPath')).toBe(
      '.git/hooks'
    );
    expect(calls(env)).not.toContain('bdui-shared restart');
  });

  test('holds the shared flock for the whole deploy execution', async () => {
    const env = fixture({
      npm_body:
        'if [ "$1" = "ci" ]; then while [ ! -f "$RELEASE_FILE" ]; do sleep 0.01; done; fi'
    });
    const release_file = path.join(env.root, 'deploy-release');
    const first = runAsync(env, { RELEASE_FILE: release_file });
    await waitFor(
      () => calls(env).filter((line) => line === 'npm ci').length === 1
    );

    const second = runAsync(env, {
      RELEASE_FILE: release_file,
      REPO_OPS_DEPLOY_PROGRESS_FD: '3',
      REPO_OPS_DEPLOY_IDLE_MS: '600000'
    });
    const done = Promise.all([exited(first), exited(second)]);
    let progress = '';
    second.stdio[3]?.on('data', (bytes) => {
      progress += bytes;
    });
    try {
      await waitFor(() => progress.includes('\n'));
      expect(progress).toBe('lock-wait\n');
      expect(calls(env).filter((line) => line === 'npm ci')).toHaveLength(1);
    } finally {
      fs.writeFileSync(release_file, 'release');
      await done;
    }
    expect(progress.startsWith('lock-wait\n1\n2\n')).toBe(true);
    expect(calls(env).filter((line) => line === 'npm ci')).toHaveLength(2);
  });

  test('refuses a target SHA that is not the local HEAD', () => {
    const env = fixture();

    const result = run(env, { sha: 'b'.repeat(40) });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('start HEAD differs');
    expect(calls(env)).toEqual([]);
  });

  test('refuses a cwd that is not the declared repo root', () => {
    const env = fixture();

    const result = run(env, { cwd: env.root });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('cwd must equal REPO_OPS_REPO_ROOT');
  });

  test('fails when the live runtime reports another source SHA', () => {
    const env = fixture({ health: 'source_sha_mismatch' });

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('source_sha_mismatch');
  });

  test('deploys with one warning line when the bd workspace probe is red', () => {
    const env = fixture({
      health: `ok ${STUB_INSTANCE_ID} bd_workspace_probe_red`
    });

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      'repo-ops deploy: warn: bd_workspace_probe: health readback reports bd_workspace_probe_red'
    );
    expect(result.stdout).toContain('repo-ops deploy ok');
    expect(calls(env)).toEqual([
      'npm ci',
      'npm run build',
      'bdui-shared restart',
      'node health',
      'node authoring',
      'node resolve',
      'install health-watch http://127.0.0.1:3000/healthz',
      'discord --channel ops'
    ]);
  });

  test('settles on the first ok that carries a warning', () => {
    const env = fixture({
      health: `ok ${STUB_INSTANCE_ID} bd_workspace_probe_red`
    });

    const result = run(env, { attempts: '2' });

    expect(result.status).toBe(0);
    expect(calls(env).filter((line) => line === 'node health')).toHaveLength(1);
  });

  test('cuts a hanging notification at its limit as a warning', () => {
    const env = fixture({
      health: `ok ${STUB_INSTANCE_ID} bd_workspace_probe_red`,
      discord_body: 'sleep 30; true'
    });
    const started = Date.now();

    const result = run(env, { notify_seconds: '1' });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('repo-ops deploy: warn: notify:');
    expect(result.stderr).toContain('timed out after 1s');
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test('sends no notification without warnings or a compatibility result', () => {
    const env = fixture();

    run(env);

    expect(calls(env)).not.toContain('discord --channel ops');
  });

  test('keeps successful compatibility output in the deploy log', () => {
    const report =
      'authoring-compat: dotfiles=ac88b2a7 beads-ui=authoring-v1/bb6ab6ad auto=pass click=human copy=human report=1';
    const env = fixture({
      compat_output: report,
      discord_body: 'printf "%s\\n" "$9" >> "$CALL_LOG"'
    });

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(report);
    expect(calls(env)).not.toContain('discord --channel ops');
  });

  test('reports a build failure from an inherited session to ops once', () => {
    const env = fixture({
      npm_body:
        'if [ "$1" = "run" ]; then echo private-build-output; exit 8; fi',
      discord_body: 'printf "%s\\n" "$9" >> "$CALL_LOG"'
    });

    const result = run(env, { detached: false });

    expect(result.status).toBe(1);
    expect(opsCalls(env.home)).toEqual([
      [
        '--channel',
        'ops',
        '--severity',
        'failure',
        '-c',
        'red',
        '-t',
        'beads-ui 배포 실패',
        expect.any(String)
      ]
    ]);
    expect(
      calls(env).filter((line) => line === 'discord --channel ops')
    ).toHaveLength(1);
    expect(calls(env)).toEqual(
      expect.arrayContaining([
        `대상 커밋 · ${env.sha}`,
        '실패 단계 · 번들 생성'
      ])
    );
    expect(calls(env).join('\n')).not.toContain('private-build-output');
  });

  test('leaves failures from a detached Worker session to the Worker', () => {
    const env = fixture({ npm_body: 'exit 8' });

    const result = run(env);

    expect(result.status).toBe(1);
    expect(calls(env)).not.toContain('discord --channel ops');
  });

  test('suppresses direct failure alerts for an unverified target', () => {
    const env = fixture();

    const result = run(env, { detached: false, sha: 'b'.repeat(40) });

    expect(result.status).toBe(1);
    expect(calls(env)).toEqual([]);
  });

  test('preserves a restart failure and marker after a failed notification', () => {
    const env = fixture({ restart_body: 'exit 8', discord_body: 'exit 9' });

    const result = run(env, { detached: false });

    expect(result.status).toBe(1);
    expect(
      calls(env).filter((line) => line === 'discord --channel ops')
    ).toHaveLength(1);
    expect(result.stderr).toContain('exited 9');
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(env.repo, '.worktrees', '.repo-ops-deploy.restart.json'),
          'utf8'
        )
      )
    ).toMatchObject({ result: 'failed' });
  });

  test('blocks deployment when the shared health watch cannot be confirmed', () => {
    const env = fixture({ watch_install_exit: 1 });

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'shared service health watch installation failed'
    );
    expect(result.stdout).not.toContain('repo-ops deploy ok');
  });

  test('reports both deploy warnings in one message without sending checker output', () => {
    const env = fixture({
      health: `ok ${STUB_INSTANCE_ID} bd_workspace_probe_red`,
      compat_output: 'private checker output',
      compat_exit: 3,
      discord_body: 'printf "%s\\n" "$9" >> "$CALL_LOG"'
    });

    const result = run(env);

    expect(result.status).toBe(0);
    expect(opsCalls(env.home)).toEqual([
      [
        '--channel',
        'ops',
        '--severity',
        'warning',
        '-c',
        'yellow',
        '-t',
        '⚠️ beads-ui 배포 경고',
        expect.any(String)
      ]
    ]);
    expect(
      calls(env).filter((line) => line === 'discord --channel ops')
    ).toHaveLength(1);
    expect(calls(env).slice(-4, -1)).toEqual([
      '무슨 일 · 작성 창 호환 검사에서 오류가 났습니다(종료 코드 3). / 작업 공간에서 Bead를 읽는 점검을 통과하지 못했습니다.',
      '영향 · 공유 서비스가 새 버전으로 실행 중입니다. 작성 창을 자동으로 열 수 있는지 확인하지 못했습니다. 작업 공간의 Bead 조회 상태는 확인되지 않았습니다.',
      '할 일 · 작성 창을 자동으로 열기 전에 배포 로그의 호환 검사 결과를 확인하세요. / 공유 서비스에서 작업 공간의 Bead 목록을 읽을 수 있는지 확인하세요.'
    ]);
  });

  test('fails when the live runtime lacks bd consumer format support', () => {
    const env = fixture({
      health: `bd_consumer_support_missing ${STUB_INSTANCE_ID}`
    });

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'runtime health readback failed: bd_consumer_support_missing'
    );
  });

  test('fails when the live runtime reports another source repo', () => {
    const env = fixture({ health: 'source_repo_mismatch' });

    const result = run(env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('source_repo_mismatch');
  });

  test('fails when execution leaves the deploy worktree dirty', () => {
    const env = fixture({
      restart_body: 'printf dirty > "$REPO_OPS_REPO_ROOT/untracked.txt"'
    });

    const result = run(env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('worktree is not tracked-clean');
  });

  test('fails when execution changes the deploy worktree HEAD', () => {
    const env = fixture({
      restart_body:
        'printf changed > "$REPO_OPS_REPO_ROOT/package.json"; git -C "$REPO_OPS_REPO_ROOT" add package.json; git -C "$REPO_OPS_REPO_ROOT" commit -qm changed'
    });

    const result = run(env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('end HEAD differs');
  });

  test('keeps a failure message free of credential-shaped values', () => {
    const env = fixture({ health: 'source_sha_mismatch' });

    const result = run(env, {});

    expect(result.stderr).not.toMatch(/gh[pousr]_[A-Za-z0-9]{16,}/);
    expect(result.stderr).not.toMatch(/Authorization|Bearer|password|secret/i);
  });

  test('spells the lockfile path as the literal the activation gate scans for (UI-ffeu)', () => {
    const text = fs.readFileSync(ADAPTER, 'utf8');

    expect(text).toContain('.worktrees/.repo-ops-deploy.lock');
  });

  test('locks under the main repository root, where the Worker locks', () => {
    const env = fixture();

    run(env);

    expect(
      fs.existsSync(path.join(env.repo, '.worktrees', '.repo-ops-deploy.lock'))
    ).toBe(true);
  });

  test('is a tracked regular executable with no provider protocol', () => {
    const text = fs.readFileSync(ADAPTER, 'utf8');
    const stat = fs.lstatSync(ADAPTER);

    expect(stat.isFile() && !stat.isSymbolicLink()).toBe(true);
    expect(stat.mode & 0o111).toBeTruthy();
    for (const retired of [
      'repo-deployctl',
      'deploy.json',
      'desired.json',
      'status.json',
      'generation'
    ]) {
      expect(text).not.toContain(retired);
    }
  });
});

/**
 * Extract the health probe the adapter really runs.
 *
 * The other tests shadow `node` with a fake that prints a canned verdict, which
 * proves the script reacts to a verdict but never that the probe reaches the
 * right one. These tests run the embedded program itself.
 *
 * @returns {string}
 */
function embeddedHealthProbe() {
  const text = fs.readFileSync(ADAPTER, 'utf8');
  const start = text.indexOf("node --input-type=module -e '");
  if (start < 0) {
    throw new Error('the adapter no longer embeds a node health probe');
  }
  const body_start = text.indexOf(
    "'",
    start + 'node --input-type=module -e'.length
  );
  const body_end = text.indexOf("\n'", body_start);
  if (body_end < 0) {
    throw new Error('the embedded health probe is not single-quoted');
  }
  return text.slice(body_start + 1, body_end + 1);
}

/**
 * Run the embedded probe with JSON responses at the fetch boundary.
 *
 * @param {unknown} body - Parsed JSON body, or null to answer 503.
 * @param {{ expect_sha?: string, expect_root?: string, wait_kinds?: string[] }} [options]
 */
async function runHealthProbe(body, options = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-'))
  );
  created_roots.push(root);
  const health_url = 'http://127.0.0.1/healthz';
  const fetch_stub = `
globalThis.fetch = async (url) => {
  switch (new URL(url).pathname) {
    case '/healthz':
      return Response.json(${JSON.stringify(body)}, { status: ${body === null ? 503 : 200} });
    case '/api/worker/human-wait/capabilities':
      return Response.json({ version: 1, wait_kinds: ${JSON.stringify(options.wait_kinds ?? ['response', 'fact'])} });
    default:
      throw new Error('unexpected probe URL: ' + url);
  }
};
`;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', fetch_stub + embeddedHealthProbe()],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        REPO_OPS_HEALTH_URL: health_url,
        REPO_OPS_EXPECT_SHA: options.expect_sha ?? 'a'.repeat(40),
        REPO_OPS_EXPECT_ROOT: options.expect_root ?? root
      }
    }
  );
  if (result.status !== 0) {
    throw new Error(`health probe exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout;
}

/**
 * A health body whose runtime identity matches and whose bd diagnostics are
 * green.
 *
 * @param {string} root
 * @param {Record<string, unknown>} [diagnostics_bd]
 */
function healthyBody(root, diagnostics_bd) {
  return {
    ok: true,
    checks: { bd: true, db: true },
    runtime: {
      source_sha: 'a'.repeat(40),
      source_repo: root,
      instance_id: STUB_INSTANCE_ID
    },
    diagnostics: {
      bd: diagnostics_bd ?? {
        version: '1.2.0-fork.1',
        producer_observations: {
          default: { format: 'bare', schema_version: null },
          envelope_opt_in: { format: 'envelope', schema_version: 2 }
        },
        producer_capabilities: ['envelope_v2', 'legacy_bare'],
        consumer_supported_formats: ['bare', 'envelope_v2'],
        workspace_probe: { ok: true },
        active_protocol_failures: { workspace_count: 0, families: [] },
        error: null
      }
    }
  };
}

describe('repo-ops/script/deploy health probe', () => {
  test('accepts matching identity with green bd diagnostics', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);

    const verdict = await runHealthProbe(healthyBody(root), {
      expect_root: root
    });

    expect(verdict).toBe(`ok ${STUB_INSTANCE_ID}`);
  });

  test('rejects a runtime that omits fact from its supported wait kinds', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);

    const verdict = await runHealthProbe(healthyBody(root), {
      expect_root: root,
      wait_kinds: ['response']
    });

    expect(verdict).toBe(`human_wait_fact_unsupported ${STUB_INSTANCE_ID}`);
  });

  test('rejects a runtime that reports no usable instance id', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root);
    delete body.runtime.instance_id;

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).toBe('runtime_identity_missing');
  });

  test('rejects an instance id the single-token verdict cannot carry', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root);
    body.runtime.instance_id = 'has a space';

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).toBe('runtime_identity_missing');
  });

  test('rejects a body whose bd diagnostics are missing', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root);
    delete body.diagnostics;

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).not.toBe('ok');
    expect(verdict).toContain('bd_diagnostics');
  });

  test('rejects an active bd protocol failure', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root, {
      version: '1.2.0-fork.1',
      producer_observations: {
        default: { format: 'bare', schema_version: null },
        envelope_opt_in: { format: 'envelope', schema_version: 2 }
      },
      producer_capabilities: ['envelope_v2', 'legacy_bare'],
      consumer_supported_formats: ['bare', 'envelope_v2'],
      workspace_probe: { ok: true },
      active_protocol_failures: { workspace_count: 1, families: ['list'] },
      error: 'bd_protocol_failure_active'
    });

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).not.toBe('ok');
  });

  test('reports a red workspace probe as an ok verdict with a warning', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root, {
      version: '1.2.0-fork.1',
      producer_observations: {
        default: { format: 'bare', schema_version: null },
        envelope_opt_in: { format: 'envelope', schema_version: 2 }
      },
      producer_capabilities: ['envelope_v2', 'legacy_bare'],
      consumer_supported_formats: ['bare', 'envelope_v2'],
      workspace_probe: { ok: false },
      active_protocol_failures: { workspace_count: 0, families: [] },
      error: null
    });

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).toBe(`ok ${STUB_INSTANCE_ID} bd_workspace_probe_red`);
  });

  test('still rejects an active bd protocol failure behind a red workspace probe', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root, {
      version: '1.2.0-fork.1',
      producer_observations: {
        default: { format: 'bare', schema_version: null },
        envelope_opt_in: { format: 'envelope', schema_version: 2 }
      },
      producer_capabilities: ['envelope_v2', 'legacy_bare'],
      consumer_supported_formats: ['bare', 'envelope_v2'],
      workspace_probe: { ok: false },
      active_protocol_failures: { workspace_count: 1, families: ['list'] },
      error: 'bd_protocol_failure_active'
    });

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).toBe(`bd_protocol_failure_active ${STUB_INSTANCE_ID}`);
  });

  test('rejects a body missing envelope_v2 consumer support', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root, {
      version: '1.2.0-fork.1',
      producer_observations: {
        default: { format: 'bare', schema_version: null },
        envelope_opt_in: { format: 'envelope', schema_version: 2 }
      },
      producer_capabilities: ['legacy_bare'],
      consumer_supported_formats: ['bare'],
      workspace_probe: { ok: true },
      active_protocol_failures: { workspace_count: 0, families: [] },
      error: null
    });

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).not.toBe('ok');
  });

  test('rejects an empty bd version', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root, {
      version: '',
      producer_observations: {
        default: { format: 'bare', schema_version: null },
        envelope_opt_in: { format: 'envelope', schema_version: 2 }
      },
      producer_capabilities: ['envelope_v2', 'legacy_bare'],
      consumer_supported_formats: ['bare', 'envelope_v2'],
      workspace_probe: { ok: true },
      active_protocol_failures: { workspace_count: 0, families: [] },
      error: null
    });

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).not.toBe('ok');
  });

  test('still rejects a source_sha mismatch', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-probe-root-'))
    );
    created_roots.push(root);
    const body = healthyBody(root);
    body.runtime.source_sha = 'b'.repeat(40);

    const verdict = await runHealthProbe(body, { expect_root: root });

    expect(verdict).toBe('source_sha_mismatch');
  });

  test('still reports an unreachable endpoint', async () => {
    const verdict = await runHealthProbe(null);

    expect(verdict).toBe('unreachable');
  });
});

/** @type {http.Server[]} */
const effect_servers = [];

afterEach(async () => {
  while (effect_servers.length > 0) {
    const server = effect_servers.pop();
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
  }
});

/**
 * One installed shared service: the deploy checkout beside the lock, a server
 * answering for it, and a copy of the script with no sibling file.
 *
 * @param {{ source_repo?: string, opening_sha?: string, opening_gate?: Promise<void> }} [options]
 */
async function effectFixture(options = {}) {
  const env = fixture();
  const state_dir = path.join(env.repo, '.worktrees');
  const deployed = path.join(state_dir, '.repo-ops-deploy');
  fs.mkdirSync(state_dir);
  git(env.repo, 'worktree', 'add', '-q', '--detach', deployed, env.sha);
  const server = http.createServer(async (request, response) => {
    const url = new URL(String(request.url), 'http://127.0.0.1');
    /** @type {Record<string, unknown>} */
    let body = {
      runtime: {
        source_sha: env.sha,
        source_repo: options.source_repo ?? deployed,
        instance_id: STUB_INSTANCE_ID
      }
    };
    const opening = /^\/api\/worker\/(authoring|resolve)-opening$/.exec(
      url.pathname
    );
    if (opening) {
      await options.opening_gate;
      body = {
        version: `${opening[1]}-v1`,
        revision: options.opening_sha ?? env.sha
      };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  });
  effect_servers.push(server);
  await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(undefined))
  );
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  const copy_dir = path.join(env.root, 'standalone');
  const real_bin = path.join(env.root, 'real-bin');
  fs.mkdirSync(copy_dir);
  fs.mkdirSync(real_bin);
  fs.copyFileSync(ADAPTER, path.join(copy_dir, 'deploy'));
  fs.symlinkSync(process.execPath, path.join(real_bin, 'node'));
  return {
    ...env,
    state_dir,
    deployed,
    script: path.join(copy_dir, 'deploy'),
    path: [real_bin, env.bin, process.env.PATH].join(path.delimiter),
    health_url: `http://127.0.0.1:${port}/healthz`
  };
}

/**
 * Query as the callers do: no target, no progress channel, no sibling file.
 *
 * @param {Awaited<ReturnType<typeof effectFixture>>} env
 * @param {{ health_url?: string, onLine?: (line: string) => void }} [options]
 */
async function queryEffect(env, options = {}) {
  const child = spawn(env.script, ['--effect'], {
    cwd: env.repo,
    env: {
      PATH: env.path,
      HOME: env.home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      CALL_LOG: env.log,
      BDUI_TEST_TOOL_ROOT: env.root,
      BDUI_TEST_PYTHON: PYTHON,
      REPO_OPS_REPO_ROOT: env.repo,
      BDUI_DEPLOY_HEALTH_URL: options.health_url ?? env.health_url
    },
    stdio: ['ignore', 'pipe', 'ignore']
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (stdout.includes('\n')) {
      options.onLine?.(stdout.slice(0, stdout.indexOf('\n')));
    }
  });
  const status = await new Promise((resolve) => child.once('close', resolve));
  const [first, ...steps] = stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status, first, steps };
}

describe('repo-ops/script/deploy --effect', () => {
  test('declares the query version its callers look for', () => {
    const source = fs.readFileSync(ADAPTER, 'utf8');

    expect(source).toContain('repo-ops-deploy-effect-v1');
  });

  test('reports the commit the shared service runs', async () => {
    const env = await effectFixture();

    const answer = await queryEffect(env);

    expect(answer).toMatchObject({
      status: 0,
      first: { effect: 1, commit: env.sha, source: 'runtime_health' }
    });
  });

  test('reports only a null commit when the service does not answer', async () => {
    const env = await effectFixture();

    const answer = await queryEffect(env, {
      health_url: 'http://127.0.0.1:1/healthz'
    });

    expect(answer).toEqual({
      status: 0,
      first: { effect: 1, commit: null, source: 'runtime_health' },
      steps: []
    });
  });

  test('reports a null commit for a service running another checkout', async () => {
    const env = await effectFixture({ source_repo: os.tmpdir() });

    const answer = await queryEffect(env);

    expect(answer.first.commit).toBeNull();
  });

  test('starts no deploy step and leaves the deploy checkout alone', async () => {
    const env = await effectFixture();

    await queryEffect(env);

    expect(calls(env)).toEqual([]);
    expect(git(env.deployed, 'rev-parse', 'HEAD')).toBe(env.sha);
    expect(git(env.deployed, 'status', '--porcelain')).toBe('');
  });

  test('never opens the deploy lock', async () => {
    const env = await effectFixture();

    await queryEffect(env);

    expect(fs.readdirSync(env.state_dir)).toEqual(['.repo-ops-deploy']);
  });

  test('lists the steps nothing proves finished', async () => {
    const env = await effectFixture();

    const answer = await queryEffect(env);

    expect(
      answer.steps.map((/** @type {any} */ row) => [row.step, row.state])
    ).toEqual([
      ['health_readback', 'unconfirmed'],
      ['authoring_compat', 'unconfirmed'],
      ['health_watch', 'missing']
    ]);
  });

  test('reports an opening readback serving another revision as missing', async () => {
    const env = await effectFixture({ opening_sha: 'b'.repeat(40) });

    const answer = await queryEffect(env);

    expect(answer.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          step: 'authoring_opening',
          state: 'missing'
        }),
        expect.objectContaining({ step: 'resolve_opening', state: 'missing' })
      ])
    );
  });

  test('lists no step once the full deploy recorded this commit and instance', async () => {
    const env = await effectFixture();
    fs.writeFileSync(
      path.join(env.state_dir, '.repo-ops-deploy.restart.json'),
      JSON.stringify({
        schema: 1,
        target_sha: env.sha,
        result: 'ok',
        instance_id: STUB_INSTANCE_ID
      })
    );

    const answer = await queryEffect(env);

    expect(answer.first.commit).toBe(env.sha);
    expect(answer.steps).toEqual([]);
  });

  test('prints the commit before the later step checks answer', async () => {
    /** @type {(value?: undefined) => void} */
    let open = () => {};
    const opening_gate = new Promise((resolve) => {
      open = resolve;
    });
    const env = await effectFixture({
      opening_gate: /** @type {Promise<void>} */ (opening_gate)
    });

    // The openings answer only after the first line, so a line held back until
    // they finish leaves them unanswered and listed.
    const answer = await queryEffect(env, { onLine: () => open() });

    expect(answer.first.commit).toBe(env.sha);
    expect(
      answer.steps.map((/** @type {any} */ row) => row.step)
    ).not.toContain('authoring_opening');
  });
});
