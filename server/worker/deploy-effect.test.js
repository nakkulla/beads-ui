import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { queryDeployEffect } from './deploy-effect.js';

const TIP = 'a'.repeat(40);
const LIVE = 'b'.repeat(40);
const DECLARATION = '#!/bin/sh\n# repo-ops-deploy-effect-v1\n';
const FIRST_LINE = `echo '{"effect":1,"commit":"${LIVE}","source":"runtime_health"}'\n`;

/** @type {string} */
let repo;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-effect-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(repo);
});

/**
 * Ask a deploy script that only exists in the committed tree.
 *
 * @param {string} script
 * @param {{ timeout_ms?: number }} [options]
 */
function query(script, options = {}) {
  return queryDeployEffect({
    repo,
    tip_sha: TIP,
    script_path: 'repo-ops/script/deploy',
    gitRun: async (args) =>
      args[0] === 'show' && args[1] === `${TIP}:repo-ops/script/deploy`
        ? { code: 0, stdout: script, stderr: '' }
        : { code: 128, stdout: '', stderr: 'missing' },
    ...options
  });
}

/**
 * A script whose first line reports a shell expression as its source.
 *
 * @param {string} expression
 */
function reporting(expression) {
  return (
    DECLARATION +
    `printf '{"effect":1,"commit":"${LIVE}","source":"%s"}\\n' "${expression}"\n`
  );
}

describe('queryDeployEffect', () => {
  test('returns the live commit and the later steps that are not proven', async () => {
    const effect = await query(
      DECLARATION +
        FIRST_LINE +
        `echo '{"step":"health_watch","state":"missing","detail":"not installed"}'\n` +
        `echo '{"step":"authoring_compat","state":"unconfirmed"}'\n`
    );

    expect(effect).toEqual({
      commit: LIVE,
      source: 'runtime_health',
      warnings: [
        { step: 'health_watch', state: 'missing', detail: 'not installed' },
        { step: 'authoring_compat', state: 'unconfirmed' }
      ]
    });
  });

  test('passes only the query flag and the repository root', async () => {
    const effect = await query(reporting('$# $1 $REPO_OPS_REPO_ROOT'));

    expect(effect?.source).toBe(`1 --effect ${repo}`);
  });

  test('runs in the repository root', async () => {
    fs.writeFileSync(path.join(repo, 'here'), 'yes');

    const effect = await query(reporting('$(cat here)'));

    expect(effect?.source).toBe('yes');
  });

  test('hides the deployment target and progress channels', async () => {
    vi.stubEnv('REPO_OPS_TARGET_SHA', TIP);
    vi.stubEnv('VERIFICATION_PROGRESS_FILE', '/progress');
    vi.stubEnv('VERIFICATION_WARNING_FILE', '/warnings');

    const effect = await query(
      reporting(
        '${REPO_OPS_TARGET_SHA-none} ${VERIFICATION_PROGRESS_FILE-none} ${VERIFICATION_WARNING_FILE-none}'
      )
    );

    expect(effect?.source).toBe('none none none');
  });

  test('removes its copy of the script', async () => {
    const effect = await query(reporting('$0'));

    expect(effect?.source).toMatch(/deploy$/);
    expect(fs.existsSync(String(effect?.source))).toBe(false);
  });

  test('never runs a script that does not declare the query', async () => {
    const effect = await query('#!/bin/sh\ntouch deployed\n' + FIRST_LINE);

    expect(effect).toBeNull();
    expect(fs.existsSync(path.join(repo, 'deployed'))).toBe(false);
  });

  test('returns nothing when the committed script cannot be read', async () => {
    const effect = await queryDeployEffect({
      repo,
      tip_sha: TIP,
      script_path: 'repo-ops/script/deploy',
      gitRun: async () => ({ code: 128, stdout: '', stderr: 'missing' })
    });

    expect(effect).toBeNull();
  });

  test.each([
    ['no output', ''],
    [
      'no commit',
      `echo '{"effect":1,"commit":null,"source":"runtime_health"}'`
    ],
    ['a short commit', `echo '{"effect":1,"commit":"abc","source":"x"}'`],
    ['another protocol version', `echo '{"effect":2,"commit":"${LIVE}"}'`],
    ['plain text first', `echo deployed\n${FIRST_LINE}`]
  ])('returns nothing for %s', async (_name, body) => {
    const effect = await query(DECLARATION + body + '\n');

    expect(effect).toBeNull();
  });

  test.each([
    ['an exit code', 'exit 3\n', 'exit 3'],
    ['a row it does not know', `echo '{"step":"x"}'\n`, 'invalid answer']
  ])(
    'keeps the commit and warns about %s after the first line',
    async (_name, rest, detail) => {
      const effect = await query(DECLARATION + FIRST_LINE + rest);

      expect(effect).toEqual({
        commit: LIVE,
        source: 'runtime_health',
        warnings: [{ step: 'effect-query', state: 'unconfirmed', detail }]
      });
    }
  );

  test('keeps the commit when the time limit ends the later checks', async () => {
    const effect = await query(DECLARATION + FIRST_LINE + 'sleep 60\n', {
      timeout_ms: 3000
    });

    expect(effect).toEqual({
      commit: LIVE,
      source: 'runtime_health',
      warnings: [
        { step: 'effect-query', state: 'unconfirmed', detail: 'timed out' }
      ]
    });
  });
});
