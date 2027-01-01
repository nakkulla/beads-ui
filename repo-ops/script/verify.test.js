/**
 * The repo-ops verify adapter (UI-vzyh §4.4) driven as the Worker drives it:
 * the real script, the three protocol variables, and a fake `npm` on `PATH`.
 *
 * The declaration test guards the other half — a script the config does not
 * name, or names with an identity the resolver rejects, verifies nothing.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { adviseWording } from '../../server/worker/advisory-check.js';
import { resolveRepoOps } from '../../server/worker/repo-ops-resolver.js';
import { RECORD_DISCORD, opsCalls } from '../../test/ops-sender.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';

// This file drives REAL child processes (git, a shell, node), so its wall time
// is process startup, not product work. Measured against the whole suite running
// in parallel, tests here reach ~4s — against a 5s default that is a coin flip,
// and the repo-ops verify gate is where the coin lands wrong. The assertions are
// unchanged; only the budget is sized for the load the suite actually creates.
vi.setConfig({ testTimeout: 30_000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER = path.join(HERE, 'verify');
const REPO_ROOT = path.dirname(path.dirname(HERE));

/** The progress channel the Worker opens for a managed verification. */
const PROGRESS = {
  REPO_OPS_VERIFY_PROGRESS_FD: '3',
  REPO_OPS_VERIFY_IDLE_MS: '600000'
};
const RETRIED =
  'retried: a.test.js failed in the full run and passed alone repeated=3';
const ADVISORY = 'advisory: guard contract size — 1234 is not under 1200';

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
 * A stand-in for the coordinator's candidate checkout plus a fake `npm` whose
 * per-subcommand exit code the test picks.
 *
 * The ADR index and citation gates read real files, so the candidate carries
 * this repository's `docs/adr` and `AGENTS.md` — the same bytes the coordinator
 * would squash into the throwaway checkout. A test that wants the gate red
 * mutates its own copy.
 *
 * `HOME` is a fixture directory: the ADR scripts are linked in from the real
 * installation, and `bin/discord` is a fake that logs, so a warning never
 * reaches the real notification channel.
 *
 * @param {{ npm_body?: string, discord?: boolean, discord_body?: string }} [options]
 */
function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-verify-'));
  created_roots.push(root);
  const repo = path.join(root, 'candidate');
  fs.mkdirSync(repo);
  // The coordinator materializes a real checkout, and the citation gate refuses
  // a `--repo` without one, so the candidate is a git repository here too.
  spawnSync('git', ['init', '-q', repo]);
  fs.cpSync(
    path.join(REPO_ROOT, 'docs', 'adr'),
    path.join(repo, 'docs', 'adr'),
    {
      recursive: true
    }
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'AGENTS.md'),
    path.join(repo, 'AGENTS.md')
  );

  const log = path.join(root, 'calls.log');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh\nprintf 'npm %s\\n' "$*" >> "$CALL_LOG"\n${options.npm_body || ''}\n`,
    'utf8'
  );
  fs.chmodSync(path.join(bin, 'npm'), 0o755);

  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
  fs.symlinkSync(
    path.join(os.homedir(), '.claude', 'skills', 'adr'),
    path.join(home, '.claude', 'skills', 'adr')
  );
  fs.mkdirSync(path.join(home, 'bin'));
  if (options.discord !== false) {
    fs.writeFileSync(
      path.join(home, 'bin', 'discord'),
      `#!/bin/sh\n${RECORD_DISCORD}\nprintf 'discord %s\\n' "$1 $2" >> "$CALL_LOG"\n${options.discord_body || ''}\n`,
      'utf8'
    );
    fs.chmodSync(path.join(home, 'bin', 'discord'), 0o755);
  }

  return { root, repo, bin, log, home };
}

test('rejects an ungraded direct ops call in the sender contract', () => {
  const env = fixture();

  const result = spawnSync(
    path.join(env.home, 'bin', 'discord'),
    ['--channel', 'ops', 'body'],
    {
      env: { ...process.env, HOME: env.home, CALL_LOG: env.log }
    }
  );

  expect(result.status).toBe(0);
  expect(() => opsCalls(env.home)).toThrow('--severity');
});

/**
 * @param {ReturnType<typeof fixture>} env
 * @param {{ sha?: string, root?: string, cwd?: string, notify_seconds?: string, progress?: Record<string,string>, progress_fd?: number }} [overrides]
 */
function run(env, overrides = {}) {
  return spawnSync(ADAPTER, [], {
    cwd: overrides.cwd || env.repo,
    stdio: ['ignore', 'pipe', 'pipe', overrides.progress_fd ?? 'pipe'],
    encoding: 'utf8',
    env: {
      ...process.env,
      // The suite reruns a failed file alone with this set to 1.
      VITEST_MAX_WORKERS: undefined,
      ...overrides.progress,
      PATH: `${env.bin}${path.delimiter}${process.env.PATH}`,
      HOME: env.home,
      CALL_LOG: env.log,
      REPO_OPS_TARGET_SHA: overrides.sha || 'a'.repeat(40),
      REPO_OPS_TARGET_BASE: 'main',
      REPO_OPS_REPO_ROOT: overrides.root || env.repo,
      REPO_OPS_VERIFY_NOTIFY_SECONDS: overrides.notify_seconds || '10'
    }
  });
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

/**
 * Commit the fixture's files so `git status --porcelain` can report a write to
 * a tracked path afterwards. The coordinator compares tree objects; this is the
 * same observation with a `git` command.
 *
 * @param {string} repo
 */
function commitAll(repo) {
  spawnSync('git', ['add', '-A'], { cwd: repo });
  spawnSync(
    'git',
    [
      '-c',
      'user.email=verify@example.invalid',
      '-c',
      'user.name=verify test',
      'commit',
      '-q',
      '-m',
      'candidate base'
    ],
    { cwd: repo }
  );
}

/**
 * Add an ADR file the generated index does not list.
 *
 * @param {string} repo
 */
function writeIndexDrift(repo) {
  fs.writeFileSync(
    path.join(repo, 'docs', 'adr', '9999-index-drift.md'),
    '---\nid: 9999\ntitle: drift\nstatus: accepted\ndate: 2026-01-01\nsummary: drift\n---\n',
    'utf8'
  );
}

/**
 * @param {string} repo
 * @returns {string} porcelain status text, empty when nothing changed
 */
function porcelain(repo) {
  return spawnSync('git', ['status', '--porcelain'], {
    cwd: repo,
    encoding: 'utf8'
  }).stdout.trim();
}

/** @param {ReturnType<typeof fixture>} env */
function observeProgress(env) {
  const file = env.log + '.progress';
  const progress_fd = fs.openSync(file, 'w');
  try {
    const result = run(env, { progress: PROGRESS, progress_fd });
    return { result, sequence: fs.readFileSync(file, 'utf8') };
  } finally {
    fs.closeSync(progress_fd);
  }
}

const WAIT_FOR_PROGRESS = `
  import fs from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";
  async function waitFor(seq) {
    const deadline = Date.now() + 5000;
    while (!fs.readFileSync(process.env.CALL_LOG + ".progress", "utf8").includes(seq + "\\n")) {
      if (Date.now() > deadline) {
        throw new Error("missing progress " + seq);
      }
      await delay(10);
    }
  }
`;

describe('repo-ops/script/verify', () => {
  test('advances once per poll of finished tests and ignores repeated completions while stalled', () => {
    const env = fixture({
      npm_body: `if [ "$1" = test ]; then
  for arg do
    case "$arg" in --reporter=./*) reporter=$PWD/\${arg#--reporter=./} ;; esac
  done
  node --input-type=module -e '
    ${WAIT_FOR_PROGRESS}
    import { pathToFileURL } from "node:url";
    const {default: Reporter} = await import(process.argv[1]);
    const reporter = new Reporter();
    reporter.onTestModuleEnd({id: "a"});
    await waitFor(6);
    // Deliver several completions in a single write so no poll can split them.
    fs.appendFileSync(new URL("./completed", pathToFileURL(process.argv[1])), "+++");
    await waitFor(7);
    reporter.onTestCaseResult({id: "a"});
    await waitFor(8);
    reporter.onTestCaseResult({id: "a"});
    reporter.onTestModuleEnd({id: "a"});
  ' "$reporter" || exit 3
  printf 'waiting\\nwaiting\\n'
  exit 2
fi`
    });

    const { result, sequence } = observeProgress(env);

    expect(sequence).toBe('1\n2\n3\n4\n5\n6\n7\n8\n');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm test failed');
  });

  test('reports finished tests in separate polls before a real Vitest module ends', () => {
    const vitest = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
    const env = fixture({
      npm_body: `if [ "$1" = test ]; then
  shift 2
  exec node '${vitest}' run --globals "$@"
fi`
    });
    fs.writeFileSync(
      path.join(env.repo, 'a.test.js'),
      // Vitest can drop an update whose throttle timer fires at exactly 100ms
      // until the next event. Finish each test outside that window.
      `${WAIT_FOR_PROGRESS}
       test('first', () => delay(250));
       test('second', async () => { await waitFor(6); await delay(250); }, 10000);
       afterAll(() => waitFor(7), 10000);`
    );

    const { result, sequence } = observeProgress(env);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(sequence).toBe('1\n2\n3\n4\n5\n6\n7\n8\n');
  });

  test('starts every run of the suite with the same arguments', () => {
    const env = fixture();
    run(env, { progress: PROGRESS });

    run(env, { progress: PROGRESS });

    const [first, second] = calls(env).filter((line) =>
      line.startsWith('npm test')
    );
    expect(first).toContain('--reporter=./');
    expect(second).toBe(first);
  });

  test('reports only completed checks before a red build and isolates npm', () => {
    const env = fixture({
      npm_body: `if env | grep -Eq '^REPO_OPS_VERIFY_(PROGRESS_FD|IDLE_MS)='; then exit 3; fi
if (printf '999\\n' >&3) 2>/dev/null; then exit 4; fi
if [ "$2" = build ]; then exit 2; fi`
    });

    const result = run(env, { progress: PROGRESS });

    expect(result.output[3]).toBe('1\n2\n3\n4\n');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm run build failed');
  });

  test('reports the five verify stages in order', () => {
    const env = fixture();

    const result = run(env);

    expect(result.stdout.match(/^repo-ops verify: step .*$/gm)).toEqual([
      'repo-ops verify: step 1/5: ADR 확인',
      'repo-ops verify: step 2/5: 의존성 설치',
      'repo-ops verify: step 3/5: 타입 검사',
      'repo-ops verify: step 4/5: 번들 생성',
      'repo-ops verify: step 5/5: 테스트'
    ]);
  });

  test('stops reporting steps when the build fails', () => {
    const env = fixture({ npm_body: 'if [ "$2" = build ]; then exit 2; fi' });

    const result = run(env);

    expect(result.stdout.match(/^repo-ops verify: step .*$/gm)?.at(-1)).toBe(
      'repo-ops verify: step 4/5: 번들 생성'
    );
  });

  test('applies the same effective Vitest grant in a direct run and through the pinned adapter', () => {
    const env = fixture({
      npm_body:
        'if [ "$1" = test ]; then shift; exec node scripts/run-verification.js test vitest run "$@"; fi'
    });
    const runner = path.join(env.home, 'bin', 'verification-resources');
    fs.writeFileSync(
      runner,
      `#!/bin/sh
printf 'lease %s\\n' "$*" >> "$CALL_LOG"
while [ "$1" != -- ]; do shift; done
shift
export VERIFICATION_MODE=auto VERIFICATION_GRANTED=2
exec "$@"
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(env.bin, 'vitest'),
      '#!/bin/sh\nprintf "vitest %s\\n" "$*" >> "$CALL_LOG"\n',
      { mode: 0o755 }
    );
    fs.mkdirSync(path.join(env.repo, 'scripts'));
    fs.copyFileSync(
      path.join(REPO_ROOT, 'scripts', 'run-verification.js'),
      path.join(env.repo, 'scripts', 'run-verification.js')
    );
    fs.writeFileSync(path.join(env.repo, 'package.json'), '{"type":"module"}');

    const direct = spawnSync(
      process.execPath,
      [
        'scripts/run-verification.js',
        'test',
        'vitest',
        'run',
        '--maxWorkers=4'
      ],
      {
        cwd: env.repo,
        env: {
          ...process.env,
          VITEST_MAX_WORKERS: undefined,
          PATH: `${env.bin}:${process.env.PATH}`,
          HOME: env.home,
          CALL_LOG: env.log
        },
        encoding: 'utf8'
      }
    );
    const worker = run(env, {
      progress: {
        VERIFICATION_RUN_ID: 'op-1',
        VERIFICATION_REQUEST_ID: 'request-1',
        VERIFICATION_ATTEMPT_ID: 'op-1',
        VERIFICATION_BEAD_ID: 'UI-a'
      }
    });

    expect(direct.status, direct.stderr).toBe(0);
    expect(worker.status, worker.stderr).toBe(0);
    expect(calls(env).filter((line) => line.startsWith('vitest '))).toEqual([
      'vitest run --maxWorkers=2',
      'vitest run --maxWorkers=2'
    ]);
    expect(calls(env).filter((line) => line.startsWith('lease '))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('--run-id op-1/test'),
        expect.stringContaining('--request-id request-1/test'),
        expect.stringContaining('--requested 4')
      ])
    );
  });

  test('runs install, type check, build and tests in order', () => {
    const env = fixture();

    const result = run(env);

    expect(result.status).toBe(0);
    expect(calls(env)).toEqual([
      'npm ci',
      'npm run tsc',
      'npm run build',
      'npm test'
    ]);
  });

  test('propagates a red build without running the suite', () => {
    const env = fixture({
      npm_body: 'if [ "$1" = run ] && [ "$2" = build ]; then exit 2; fi'
    });

    const result = run(env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('npm run build failed');
    expect(calls(env)).toEqual(['npm ci', 'npm run tsc', 'npm run build']);
  });

  test('leaves the candidate tracked tree untouched', () => {
    const env = fixture();
    commitAll(env.repo);

    const result = run(env);

    expect(result.status).toBe(0);
    expect(porcelain(env.repo)).toBe('');
  });

  test('fails on a red type check without running the suite', () => {
    const env = fixture({
      npm_body: 'if [ "$1" = run ] && [ "$2" = tsc ]; then exit 2; fi'
    });

    const result = run(env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('npm run tsc failed');
    expect(calls(env)).toEqual(['npm ci', 'npm run tsc']);
  });

  test.each(['ci', 'run tsc', 'run build', 'test'])(
    'hands on the exit 124 of npm %s',
    (step) => {
      const env = fixture({
        npm_body: `if [ "$*" = "${step}" ]; then exit 124; fi`
      });

      const result = run(env);

      expect(result.status).toBe(124);
      expect(result.stderr).toContain(`npm ${step} failed`);
    }
  );

  test('fails on a red suite', () => {
    const env = fixture({ npm_body: 'if [ "$1" = test ]; then exit 1; fi' });

    const result = run(env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('npm test failed');
  });

  test('fails on ADR index drift this change made before paying the install cost', () => {
    const env = fixture();
    commitAll(env.repo);
    writeIndexDrift(env.repo);

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ADR index drift check failed');
    expect(calls(env)).toEqual([]);
  });

  /**
   * Let the ADR index check end with 124, and nothing else.
   *
   * @param {ReturnType<typeof fixture>} env
   */
  function expireIndexCheck(env) {
    const python = spawnSync('which', ['python3'], { encoding: 'utf8' });
    fs.writeFileSync(
      path.join(env.bin, 'python3'),
      `#!/bin/sh\ncase "$1" in */adr-index.py) exit 124 ;; esac\nexec ${python.stdout.trim()} "$@"\n`,
      { mode: 0o755 }
    );
  }

  test('hands on the exit 124 of an ADR check that blocks this change', () => {
    const env = fixture();
    commitAll(env.repo);
    writeIndexDrift(env.repo);
    expireIndexCheck(env);

    const result = run(env);

    expect(result.status).toBe(124);
    expect(result.stderr).toContain('ADR index drift check failed: exit 124');
    expect(calls(env)).toEqual([]);
  });

  test('warns on the exit 124 of an ADR check that does not block this change', () => {
    const env = fixture();
    commitAll(env.repo);
    expireIndexCheck(env);

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      'repo-ops verify: warn: adr-index: ADR index drift check failed'
    );
  });

  test('warns on ADR index drift a change outside docs/adr did not make', () => {
    const env = fixture({ discord_body: 'printf "%s\\n" "$9" >> "$CALL_LOG"' });
    writeIndexDrift(env.repo);
    commitAll(env.repo);
    fs.writeFileSync(path.join(env.repo, 'unrelated.js'), 'export {};\n');

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      'repo-ops verify: warn: adr-index: ADR index drift check failed'
    );
    expect(result.stdout).toContain('repo-ops verify ok: base=main');
    expect(opsCalls(env.home)).toEqual([
      [
        '--channel',
        'ops',
        '--severity',
        'warning',
        '-c',
        'yellow',
        '-t',
        '⚠️ beads-ui 머지 전 검증 경고',
        expect.any(String)
      ]
    ]);
    expect(calls(env)).toEqual([
      'npm ci',
      'npm run tsc',
      'npm run build',
      'npm test',
      'discord --channel ops',
      '무슨 일 · 설계 결정 목록 검사에서 오류가 났습니다(종료 코드 1). 이 변경은 검사 대상 경로를 건드리지 않았습니다.',
      '영향 · 필수 검증을 모두 통과했습니다. 이 경고로 머지가 멈추지는 않습니다.',
      '할 일 · 없음',
      `대상 커밋 · ${'a'.repeat(40)}`
    ]);
  });

  test('fails on ADR index drift staged the way the coordinator squashes', () => {
    const env = fixture();
    commitAll(env.repo);
    writeIndexDrift(env.repo);
    spawnSync('git', ['add', '-A'], { cwd: env.repo });

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ADR index drift check failed');
  });

  test('fails on ADR index drift when a staged ADR path is put back in the working tree', () => {
    const env = fixture();
    writeIndexDrift(env.repo);
    commitAll(env.repo);
    const staged = path.join(env.repo, 'docs', 'adr', 'staged-note.txt');
    fs.writeFileSync(staged, 'note\n', 'utf8');
    spawnSync('git', ['add', '--', staged], { cwd: env.repo });
    fs.rmSync(staged);

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ADR index drift check failed');
  });

  test('carries the detail line under a validation heading into the warning', () => {
    const env = fixture();
    fs.writeFileSync(
      path.join(env.repo, 'docs', 'adr', '9999-bad-status.md'),
      '---\nid: 9999\ntitle: bad\nstatus: bogus\ndate: 2026-01-01\nsummary: bad\n---\n',
      'utf8'
    );
    commitAll(env.repo);

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      "warn: adr-index: ADR index drift check failed: ADR validation failed (1): 9999-bad-status.md: key 'status' must be one of"
    );
  });

  test('warns on ADR index drift when the changed paths are unreadable', () => {
    const env = fixture({ discord_body: 'printf "%s\\n" "$9" >> "$CALL_LOG"' });
    writeIndexDrift(env.repo);

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('not blocking: changed paths are unknown');
    expect(calls(env).slice(-4, -1)).toEqual([
      '무슨 일 · 설계 결정 목록 검사에서 오류가 났습니다(종료 코드 1). 이 변경이 검사 대상 경로에 닿았는지 확인하지 못했습니다.',
      '영향 · 필수 검증을 모두 통과했습니다. 이 경고로 머지가 멈추지는 않습니다.',
      '할 일 · 머지 전에 후보의 변경 경로와 검증 로그를 확인하세요.'
    ]);
  });

  test('cuts a hanging notification at its limit as a warning', () => {
    const env = fixture({ discord_body: 'sleep 30; true' });
    writeIndexDrift(env.repo);
    commitAll(env.repo);
    const started = Date.now();

    const result = run(env, { notify_seconds: '1' });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('repo-ops verify: warn: notify:');
    expect(result.stderr).toContain('timed out after 1s');
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test('warns on ADR index drift when the change is empty', () => {
    const env = fixture();
    writeIndexDrift(env.repo);
    commitAll(env.repo);

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('not blocking: this change does not touch');
  });

  test('records a missing notification tool as one more warning', () => {
    const env = fixture({ discord: false });
    writeIndexDrift(env.repo);
    commitAll(env.repo);

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      'repo-ops verify: warn: notify: cannot run'
    );
    expect(result.stderr).toContain(
      'repo-ops verify: warn: adr-index: ADR index drift check failed'
    );
  });

  test.each([
    ['without the progress channel', undefined],
    ['over the progress channel', PROGRESS]
  ])('notifies each warning of a passing suite %s', (_, progress) => {
    const env = fixture({
      npm_body: `if [ "$1" = test ]; then
  printf 'warnings: 1 (retried=1 baseline=0 advisory=0)\\n'
  printf 'warning: ${RETRIED}\\nwarning: ${ADVISORY}\\nwarning: ${ADVISORY}\\n'
fi`,
      discord_body: 'printf "%s\\n" "$9" >> "$CALL_LOG"'
    });

    const result = run(env, { progress });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr.match(/^repo-ops verify: warn: .*$/gm)).toEqual([
      'repo-ops verify: warn: test: ' + RETRIED,
      'repo-ops verify: warn: test: ' + ADVISORY
    ]);
    expect(calls(env).slice(4)).toEqual([
      'discord --channel ops',
      '무슨 일 · ' + RETRIED,
      '무슨 일 · ' + ADVISORY,
      '영향 · 필수 검증을 모두 통과했습니다. 이 경고로 머지가 멈추지는 않습니다.',
      '할 일 · 없음',
      `대상 커밋 · ${'a'.repeat(40)}`
    ]);
  });

  test('notifies the first ten warnings of a suite and counts the rest', () => {
    const env = fixture({
      npm_body: `if [ "$1" = test ]; then
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo "warning: retried: $i"; done
  echo "warning: baseline: old"
fi`,
      discord_body: 'printf "%s\\n" "$9" >> "$CALL_LOG"'
    });

    const result = run(env);

    expect(result.status, result.stderr).toBe(0);
    const notices = calls(env).filter((line) => line.startsWith('무슨 일 · '));
    expect(notices[0]).toBe('무슨 일 · baseline: old');
    expect(notices.slice(-2)).toEqual([
      '무슨 일 · retried: 9',
      '무슨 일 · 3 more in the log'
    ]);
  });

  test('keeps the output of the suite in its log', () => {
    const env = fixture({
      npm_body:
        'if [ "$1" = test ]; then printf "suite out"; printf "suite err" >&2; fi'
    });

    const result = run(env);

    expect(result.stdout).toContain('step 5/5: 테스트\nsuite out');
    expect(result.stderr).toContain('suite err');
  });

  test('sends no warning notification when a blocking step fails', () => {
    const env = fixture({
      npm_body: `if [ "$1" = test ]; then echo 'warning: ${RETRIED}'; exit 1; fi`
    });
    writeIndexDrift(env.repo);
    commitAll(env.repo);

    const result = run(env);

    expect(result.status).toBe(1);
    expect(calls(env)).not.toContain('discord --channel ops');
  });

  test('fails on guidance citing an ADR that does not exist', () => {
    const env = fixture();
    commitAll(env.repo);
    fs.appendFileSync(
      path.join(env.repo, 'AGENTS.md'),
      '\n- 없는 결정을 가리키는 문장이다(ADR 9998).\n',
      'utf8'
    );

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('stale ADR guidance citation check failed');
    expect(calls(env)).toEqual([]);
  });

  test('fails on a stale citation when the change touches only CLAUDE.md', () => {
    const env = fixture();
    commitAll(env.repo);
    fs.writeFileSync(
      path.join(env.repo, 'CLAUDE.md'),
      '@AGENTS.md\n\n- 없는 결정을 가리키는 문장이다(ADR 9998).\n',
      'utf8'
    );

    const result = run(env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('stale ADR guidance citation check failed');
    expect(calls(env)).toEqual([]);
  });

  test('warns on a stale citation a change outside its inputs did not make', () => {
    const env = fixture();
    fs.appendFileSync(
      path.join(env.repo, 'AGENTS.md'),
      '\n- 없는 결정을 가리키는 문장이다(ADR 9998).\n',
      'utf8'
    );
    commitAll(env.repo);
    fs.writeFileSync(path.join(env.repo, 'unrelated.js'), 'export {};\n');

    const result = run(env);

    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(
      /repo-ops verify: warn: adr-cite: stale ADR guidance citation check failed: AGENTS\.md:\d+: missing ADR 9998/
    );
  });

  test('refuses a cwd that is not the declared repo root', () => {
    const env = fixture();

    const result = run(env, { cwd: env.root });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('cwd must equal REPO_OPS_REPO_ROOT');
    expect(calls(env)).toEqual([]);
  });

  test('refuses a target SHA that is not 40 lowercase hex', () => {
    const env = fixture();

    const result = run(env, { sha: 'HEAD' });

    expect(result.status).not.toBe(0);
    expect(calls(env)).toEqual([]);
  });

  test('is a tracked regular executable', () => {
    const stat = fs.lstatSync(ADAPTER);

    expect(stat.isFile() && !stat.isSymbolicLink()).toBe(true);
    expect(stat.mode & 0o111).toBeTruthy();
    expect(
      spawnSync('git', ['ls-files', '--stage', 'repo-ops/script/verify'], {
        cwd: REPO_ROOT,
        encoding: 'utf8'
      }).stdout.trim()
    ).toMatch(/^100755 /);
  });
});

/**
 * The Worker never reads `repo-ops/config.toml` from a working tree — it reads
 * the blob at a pinned SHA — so the declaration is asserted through the real
 * resolver at HEAD. An edit that is not committed yet is, to the Worker, not a
 * declaration at all, and this test says the same thing.
 */
describe('repo-ops/config.toml verify declaration', () => {
  /**
   * @param {string[]} args
   * @param {{ cwd: string }} options
   */
  const gitRun = async (args, options) => {
    const result = spawnSync('git', args, {
      cwd: options.cwd,
      encoding: 'utf8'
    });
    return {
      code: typeof result.status === 'number' ? result.status : 1,
      stdout: result.stdout || '',
      stderr: result.stderr || ''
    };
  };

  const headSha = () =>
    spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    }).stdout.trim();

  test('resolves the verify declaration and script identity at HEAD', async () => {
    const resolved = await resolveRepoOps({
      repo: REPO_ROOT,
      sha: headSha(),
      gitRun
    });

    expect(resolved.ok).not.toBe(false);
    expect(resolved.verify).toMatchObject({
      script: 'repo-ops/script/verify',
      timeout_ms: 600000,
      mode: '100755',
      object_type: 'blob'
    });
  });

  test('keeps the deploy declaration alongside it', async () => {
    const resolved = await resolveRepoOps({
      repo: REPO_ROOT,
      sha: headSha(),
      gitRun
    });

    expect(resolved.base).toBe('main');
    expect(resolved.deploy).toMatchObject({
      script: 'repo-ops/script/deploy'
    });
  });

  function actionInstructions() {
    const agents = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    return agents.split('## GitHub Actions')[1]?.split('\n## ')[0] || '';
  }

  test('links the GitHub Actions instructions to an accepted decision in the active index', () => {
    adviseWording('AGENTS.md GitHub Actions decision', () => {
      const directory = path.join(REPO_ROOT, 'docs', 'adr');
      const index = fs.readFileSync(path.join(directory, 'README.md'), 'utf8');
      const active =
        index.split('## 현재 유효한 결정')[1]?.split('\n## ')[0] || '';

      const id = /\bADR (UI-[a-z0-9-]+)\b/u.exec(actionInstructions())?.[1];
      const row = active
        .split('\n')
        .find((line) => line.split('|')[1]?.trim() === id);
      const file = /\]\(([^/)]+\.md)\)/u.exec(row || '')?.[1];

      expect(id).toBeTruthy();
      expect(file).toBeTruthy();
      const decision = fs
        .readFileSync(path.join(directory, file || ''), 'utf8')
        .split('\n---')[0];
      expect(/^id:\s*['"]?([\w-]+)['"]?\s*$/mu.exec(decision)?.[1]).toBe(id);
      expect(decision).toMatch(/^status:\s*['"]?accepted['"]?\s*$/mu);
    });
  });

  test('names the declared verification script in the GitHub Actions instructions', async () => {
    const resolved = await resolveRepoOps({
      repo: REPO_ROOT,
      sha: headSha(),
      gitRun
    });

    adviseWording('AGENTS.md GitHub Actions verification script', () => {
      const script = /`\[verify\]`\s*\(`([^`]+)`\)/u.exec(
        actionInstructions()
      )?.[1];

      expect(script).toBe(path.relative(REPO_ROOT, ADAPTER));
      expect(script).toBe(resolved.verify?.script);
    });
  });
});
