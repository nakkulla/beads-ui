import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  IMPL_REVIEW_FIRST_KEY,
  parseImplReviewFirst
} from '../workflow-enrich.js';
import { compareIssueIndex } from './compare-projection.js';

// Waits on a REAL python child, so wall time is process startup under the load
// the parallel suite creates, not product work.
vi.setConfig({ testTimeout: 30_000 });

/**
 * 이 파일은 게이트가 아니라 개발자 도구다. dotfiles 체크아웃·python·PyYAML이
 * 갖춰진 자리에서만 돌고, 돌 때는 계약의 consumer_surface 값을 직접 읽어 비교
 * 화면이 읽는 `impl_review_first` 키와 형식을 대조한다.
 */
const DOTFILES_ROOT =
  process.env.DOTFILES_ROOT || path.join(os.homedir(), 'GitHub', 'dotfiles');

const CONTRACT = path.join(DOTFILES_ROOT, 'docs/contracts/workflow-state.yaml');

const READ_SURFACE = [
  'import json, sys, yaml',
  'data = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))',
  'meta = data["consumer_surface"]["metadata"]',
  'print(json.dumps({"keys": meta["keys"], "formats": meta["required_formats"]}))'
].join('\n');

const SHA = 'a'.repeat(40);

/**
 * PyYAML은 시스템 python3에 없을 수 있으므로 dotfiles의 repo-local venv를 먼저
 * 본다.
 *
 * @returns {string|null}
 */
function resolvePython() {
  const candidates = [
    process.env.DOTFILES_PYTHON,
    path.join(DOTFILES_ROOT, '.venv/bin/python'),
    'python3'
  ];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const probe = spawnSync(candidate, ['-c', 'import yaml'], {
      stdio: 'ignore'
    });
    if (probe.status === 0) {
      return candidate;
    }
  }
  return null;
}

const PYTHON = fs.existsSync(CONTRACT) ? resolvePython() : null;

const describeCrossRuntime = PYTHON ? describe : describe.skip;

/**
 * Read the contract consumer surface once per test.
 *
 * @returns {{ keys: string[], formats: Record<string, string> }}
 */
function readSurface() {
  const run = spawnSync(
    /** @type {string} */ (PYTHON),
    ['-c', READ_SURFACE, CONTRACT],
    { encoding: 'utf8' }
  );
  if (run.status !== 0) {
    throw new Error(run.stderr);
  }
  return JSON.parse(run.stdout);
}

/**
 * Fill the contract format with concrete numbers, keeping or dropping the
 * optional coverage part.
 *
 * @param {string} format
 * @param {boolean} with_coverage
 * @param {string} [reviewer]
 * @returns {string}
 */
function fillFormat(format, with_coverage, reviewer = 'codex') {
  return format
    .replace(
      '[:c<met>/p<partial>/x<missing>]',
      with_coverage ? ':c14/p1/x1' : ''
    )
    .replace('<reviewer>', reviewer)
    .replace('<blocking>', '2')
    .replace('<minor>', '1')
    .replace('<APPROVE|REVISE>', 'REVISE')
    .replace('<full-40-hex-sha>', SHA);
}

describeCrossRuntime('dotfiles impl_review_first contract parity', () => {
  test('lists the first-review key in the consumer surface', () => {
    const surface = readSurface();

    expect(surface.keys).toContain(IMPL_REVIEW_FIRST_KEY.key);
  });

  test('matches the first-review format of the consumer surface', () => {
    const surface = readSurface();

    expect(surface.formats[IMPL_REVIEW_FIRST_KEY.key]).toBe(
      IMPL_REVIEW_FIRST_KEY.format
    );
  });

  test.each([
    [true, { met: 14, partial: 1, missing: 1 }],
    [false, null]
  ])(
    'parses a value built from the contract format with coverage=%s',
    (with_coverage, coverage) => {
      const surface = readSurface();
      const value = fillFormat(
        surface.formats[IMPL_REVIEW_FIRST_KEY.key],
        with_coverage
      );

      const parsed = parseImplReviewFirst(value);

      expect(parsed).toEqual({
        reviewer: 'codex',
        blocking: 2,
        minor: 1,
        coverage,
        verdict: 'REVISE',
        anchor: SHA
      });
    }
  );

  test.each([
    [true, { met: 14, partial: 1, missing: 1 }],
    [false, null]
  ])(
    'reads a contract-shaped value from snapshot metadata with coverage=%s',
    (with_coverage, coverage) => {
      const surface = readSurface();
      const key = /** @type {string} */ (
        surface.keys.find((name) => name === IMPL_REVIEW_FIRST_KEY.key)
      );
      // The writer guard admits `:` and `+` in the reviewer token.
      const value = fillFormat(
        surface.formats[key],
        with_coverage,
        'sol:xhigh+fast'
      );
      const peek = () => ({
        id_index: new Map([
          ['UI-1', { title: 't', metadata: { [key]: value } }]
        ])
      });

      const parsed = parseImplReviewFirst(
        compareIssueIndex('/repo', { peek })['UI-1'].impl_review_first
      );

      expect(parsed).toEqual({
        reviewer: 'sol:xhigh+fast',
        blocking: 2,
        minor: 1,
        coverage,
        verdict: 'REVISE',
        anchor: SHA
      });
    }
  );
});
