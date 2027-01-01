import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { privateRecord, savePrivate } from './verification-queue.js';
import { judgeSuite, reportModules } from './verification-rerun.js';

const INPUTS = 'scripts/verification-inputs.json';
const ERROR = {
  test: 'fixture',
  message: 'same first line\nsecond',
  diff: '- 1\n+ 2'
};

/** @param {string} [scenario] */
function fixture(scenario = '') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'judge-')));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    removeTempDir(dir);
  });
  vi.stubEnv('HOME', dir);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  vi.stubEnv('VERIFICATION_WARNING_FILE', path.join(dir, 'warnings'));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'));
  /** @param {...string} args */
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=test@example.invalid',
        ...args
      ],
      { cwd: root, encoding: 'utf8' }
    );
  /**
   * @param {string} file
   * @param {string} text
   */
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  git('init', '-q');
  const manifest = JSON.stringify({
    version: 1,
    common: ['common/'],
    tests: { 'old.test.js': ['input'] }
  });
  write('.gitignore', 'node_modules/\n');
  write('input', 'original');
  write('old.test.js', "test('fixture', () => expect(1).toBe(2));");
  write('ok.test.js', "test('ok', () => expect(true).toBe(true));");
  if (scenario !== 'candidate declaration') {
    write(INPUTS, scenario === 'invalid declaration' ? '{}' : manifest);
  }
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const base_sha = git('rev-parse', 'HEAD').trim();
  if (scenario !== 'no changes') {
    write('other', 'change');
  }
  switch (scenario) {
    case 'candidate declaration':
      write(INPUTS, manifest);
      break;
    case 'staged input':
      write('input', 'staged');
      git('add', 'input');
      write('input', 'original');
      break;
    case 'base only input':
      git('rm', '-q', 'input');
      git('commit', '-qm', 'delete input');
      break;
    case 'working input':
      write('input', 'changed');
      break;
    case 'test itself':
      write('old.test.js', 'changed');
      break;
    case 'new common input':
      fs.mkdirSync(path.join(root, 'common'));
      write('common/new', 'untracked');
      break;
    case 'clone setup failure':
      fs.rmdirSync(path.join(root, 'node_modules'));
      break;
  }
  const output = path.join(dir, 'result');
  const base = {
    root,
    base_sha,
    deadline_ms: scenario === 'expired' ? 1 : undefined
  };
  return { root, dir, base, output, git };
}

test('passes a reproduced failure in a disposable base checkout and records one baseline item', async () => {
  const { root, dir, base, output, git } = fixture();
  const before = git('worktree', 'list', '--porcelain');
  const command = [
    path.resolve('node_modules/vitest/vitest.mjs'),
    'run',
    '--globals',
    '--maxWorkers=1'
  ];
  reportModules(command);
  /** @type {string[]} */
  const roots = [];
  /**
   * @param {string[]} argv
   * @param {string} file
   * @param {string} [cwd]
   */
  const run = (argv, file, cwd = root) => {
    roots.push(cwd);
    const child = spawnSync(process.execPath, argv, {
      cwd,
      env: { ...process.env, VERIFICATION_MODULES_FILE: file },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      timeout: 10000
    });
    expect(child.status, String(child.stderr)).toBe(1);
    return child.status;
  };
  const code = run(command, output + '.modules');

  const result = await judgeSuite(
    command,
    output,
    code,
    async (...args) => run(...args),
    () => {},
    base
  );

  expect(result?.passed).toBe(true);
  expect(result?.record.baseline).toEqual(['old.test.js']);
  expect(result?.record.warnings).toEqual([
    'warnings: 1 (retried=0 baseline=1 advisory=0)',
    'warning: baseline: old.test.js fails the same way on base ' +
      base.base_sha.slice(0, 12)
  ]);
  expect(
    Object.values(privateRecord(path.join(dir, 'warnings')).items)
  ).toEqual(['baseline']);
  expect(roots).toHaveLength(3);
  expect(roots[2]).not.toBe(root);
  expect(fs.existsSync(roots[2])).toBe(false);
  expect(git('worktree', 'list', '--porcelain')).toBe(before);
}, 40000);

/** @param {string} scenario */
async function judge(scenario) {
  const { base, output, root } = fixture(scenario);
  const names =
    scenario === 'mixed'
      ? ['new.test.js', 'old.test.js']
      : [scenario === 'undeclared' ? 'new.test.js' : 'old.test.js'];
  /**
   * @param {string} file
   * @param {string} [cwd]
   */
  function failed(file, cwd = root) {
    const error = { ...ERROR };
    if (cwd !== root) {
      if (scenario === 'diff') {
        error.diff += ' extra';
      }
      if (scenario === 'message') {
        error.message += ' extra';
      }
      if (scenario === 'test name') {
        error.test += ' other';
      }
      if (scenario === 'dirty clone') {
        fs.writeFileSync(path.join(cwd, 'input'), 'dirty');
      }
    }
    return {
      file: path.join(cwd, file),
      project: 'node',
      state: 'failed',
      errors: scenario === 'missing errors' ? [] : [error]
    };
  }
  const run = { version: 1, reason: 'failed', errors: 0 };
  savePrivate(output + '.modules', {
    ...run,
    total: names.length + 1,
    modules: [
      ...names.map((name) => failed(name)),
      { file: path.join(root, 'ok.test.js'), project: 'node', state: 'passed' }
    ]
  });
  /** @type {string[]} */
  const lines = [];
  const result = await judgeSuite(
    ['vitest', 'run'],
    output,
    1,
    async (argv, file, cwd = root) => {
      const module = failed(path.basename(argv[2]), cwd);
      const passed = cwd !== root && scenario === 'passes';
      if (passed) {
        module.state = 'passed';
      }
      if (cwd !== root && scenario === 'wrong project') {
        module.project = 'other';
      }
      savePrivate(file, {
        ...run,
        reason: module.state,
        total: 1,
        modules: [module]
      });
      return passed ? 0 : 1;
    },
    (line) => lines.push(line),
    base
  );
  return { result, lines };
}

test.each([
  'undeclared',
  'candidate declaration',
  'invalid declaration',
  'no changes',
  'staged input',
  'working input',
  'base only input',
  'test itself',
  'new common input',
  'passes',
  'diff',
  'message',
  'test name',
  'wrong project',
  'missing errors',
  'dirty clone',
  'clone setup failure',
  'expired'
])('keeps an unconfirmed failure blocking: %s', async (scenario) => {
  const { result } = await judge(scenario);

  expect(result).toMatchObject({
    passed: false,
    record: {
      baseline: [],
      final: true,
      failed: [scenario === 'undeclared' ? 'new.test.js' : 'old.test.js']
    }
  });
});

test('keeps only the new failure in the final repair evidence', async () => {
  const { result, lines } = await judge('mixed');

  expect(result).toMatchObject({
    passed: false,
    record: { baseline: ['old.test.js'], failed: ['new.test.js'], final: true }
  });
  for (const run of /** @type {const} */ (['full', 'alone'])) {
    expect(
      result?.record.run_failures?.[run].files.map((row) => row.file)
    ).toEqual(['new.test.js']);
  }
  expect(
    lines.filter((line) => line.startsWith('verification: failed alone:'))
  ).toEqual(['verification: failed alone: new.test.js']);
  expect(lines.filter((line) => line.startsWith('warning:'))).toEqual([
    expect.stringContaining('baseline: old.test.js')
  ]);
});

test('declares existing cross-runtime tests and their direct inputs', () => {
  const manifest = JSON.parse(fs.readFileSync(INPUTS, 'utf8'));
  const tests = Object.keys(manifest.tests);
  /**
   * @param {string} file
   * @param {RegExp} pattern
   */
  const named = (file, pattern) =>
    [...fs.readFileSync(file, 'utf8').matchAll(pattern)].map(
      ([, name]) => name
    );

  expect(tests).toHaveLength(6);
  for (const file of tests) {
    const directory = path.dirname(file);
    const imports = named(
      file,
      /(?:from\s+|import\s*\(?\s*)['"](\.[^'"]+)['"]/g
    ).map((name) => path.join(directory, name));
    const dependencies = [
      ...imports,
      // A value under test can be defined behind a re-export.
      ...imports.flatMap((module) =>
        named(module, /^export \{[^}]*\} from '(\.[^']+)'/gm).map((name) =>
          path.join(path.dirname(module), name)
        )
      ),
      // A file the test opens by its name.
      ...named(file, /'(\w[\w./-]*\.\w+)'/g).flatMap((name) =>
        [name, path.join(directory, '__fixtures__', name)].filter((target) =>
          fs.existsSync(target)
        )
      )
    ];
    /** @type {string[]} */
    const inputs = [...manifest.common, ...manifest.tests[file]];
    for (const dependency of dependencies) {
      expect(
        inputs.some((input) =>
          input.endsWith('/')
            ? dependency.startsWith(input)
            : dependency === input
        ),
        file + ': ' + dependency
      ).toBe(true);
    }
  }
});
