/** @vitest-environment node */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  mergeSessionDefaults,
  validateSessionDefaultsPatch
} from '../session-defaults.js';
import { recommendationEnv } from './difficulty.js';
import {
  EXECUTION_DEFAULTS_PATH,
  reviewAutoSupport
} from './execution-defaults.js';
import { reviewSelections } from './review-selection.js';

const selector = path.join(
  homedir(),
  '.codex/skills/workflow/scripts/review-selector.py'
);

test('keeps installed request and output support independent', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'review-contract-'));
  const tool = path.join(
    cwd,
    'src/shared/skills/flow/workflow/scripts/review-selector.py'
  );
  const contracts = path.join(cwd, 'generated/contracts');
  try {
    mkdirSync(path.dirname(tool), { recursive: true });
    mkdirSync(contracts, { recursive: true });
    writeFileSync(tool, '');
    writeFileSync(
      path.join(contracts, 'execution-defaults.json'),
      readFileSync(EXECUTION_DEFAULTS_PATH)
    );
    const pinned = JSON.parse(
      readFileSync(
        path.join(path.dirname(EXECUTION_DEFAULTS_PATH), 'workflow-keys.json'),
        'utf8'
      )
    ).review_auto;
    const contract = path.join(contracts, 'workflow-keys.json');

    writeFileSync(contract, '{}');
    const old = reviewAutoSupport(tool);
    writeFileSync(
      contract,
      JSON.stringify({ review_auto: { ...pinned, selection: null } })
    );
    const input = reviewAutoSupport(tool);
    writeFileSync(
      contract,
      JSON.stringify({
        review_auto: { ...pinned, requests: { effort: pinned.requests.effort } }
      })
    );
    const partial = reviewAutoSupport(tool);

    expect(old).toEqual({ model: false, effort: false, selection: false });
    expect(input).toEqual({ model: true, effort: true, selection: false });
    expect(partial).toEqual({ model: false, effort: true, selection: true });
  } finally {
    removeTempDir(cwd);
  }
});

test('round trips both profiles and all review gates with the installed selector and reuses the pin', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'review-auto-'));
  let calls = 0;
  const server = createServer((_request, response) => {
    calls++;
    response.end(
      JSON.stringify({
        available: true,
        account: 'fixture-private',
        ageSeconds: 1,
        windows: [{ key: '5h', pct: 20 }]
      })
    );
  });
  try {
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(true))
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw Error('missing local port');
    }
    writeFileSync(
      path.join(cwd, 'worker-url'),
      `#!/bin/sh\necho '{"effective_url":"http://127.0.0.1:${address.port}"}'\n`,
      { mode: 0o700 }
    );
    const env = {
      HOME: cwd,
      PATH: [cwd, process.env.PATH].join(path.delimiter),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      CODEX_SILENT: '1'
    };
    /** @param {...string} args */
    const git = (...args) =>
      execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('commit', '--allow-empty', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'review');
    writeFileSync(path.join(cwd, 'design.md'), '---\nscope:\n  - docs/\n---\n');
    git('add', 'design.md');
    git('commit', '-qm', 'design');
    const head = git('rev-parse', 'HEAD');
    writeFileSync(path.join(cwd, 'draft'), 'draft');
    const digest = createHash('sha256')
      .update('draft')
      .digest('hex')
      .slice(0, 12);
    for (const [
      gate,
      prefix,
      review_model = 'auto',
      review_effort = 'auto'
    ] of [
      ['spec', 'codex_spec'],
      ['plan', 'codex_plan'],
      ['implementation', 'impl'],
      ['implementation', 'quick_fix_impl'],
      ['implementation', 'impl', 'opus'],
      ['implementation', 'quick_fix_impl', 'auto', 'high']
    ]) {
      const anchor = gate === 'plan' ? digest : head;
      const request = {
        [prefix + '_review_model']: review_model,
        [prefix + '_review_effort']: review_effort,
        [prefix + '_review_speed']: 'fast'
      };
      const validated = validateSessionDefaultsPatch(request);
      if (!validated.ok) {
        throw Error(validated.reason);
      }
      const stored = mergeSessionDefaults(
        prefix === 'quick_fix_impl' ? { impl_review_model: 'fable' } : {},
        validated.patch
      );
      writeFileSync(path.join(cwd, 'settings.json'), JSON.stringify(stored));
      const authors = ['agy', 'codex'];
      const revision = {
        gate,
        anchor,
        base,
        previous: null,
        runtimes: authors,
        units: { 'unit-01': authors },
        ...(gate === 'implementation'
          ? { execution: { 'unit-01': { delegated: authors } } }
          : {})
      };
      const metadata = /** @type {Record<string,any>} */ ({
        route: prefix === 'quick_fix_impl' ? 'quick_fix' : 'spec_backed',
        review_authorship: { version: 1, [gate]: [revision] }
      });
      const args = [
        selector,
        '--gate',
        gate,
        '--controller-runtime',
        'codex',
        '--repo',
        cwd,
        '--bead-json',
        '-',
        '--kv-json',
        'settings.json',
        '--anchor',
        anchor,
        '--round',
        '1',
        '--json',
        ...(gate === 'implementation'
          ? ['--base-ref', 'main']
          : ['--spec-path', 'design.md']),
        ...(gate === 'plan' ? ['--draft', 'draft'] : [])
      ];
      /** @param {string[]} flags
       * @param {string} attempt_id */
      async function invoke(flags, attempt_id) {
        const recommendation =
          gate === 'implementation'
            ? recommendationEnv(
                {
                  settings: { impl_runtime: 'codex' },
                  values: {
                    impl_review_model: review_model,
                    impl_review_effort: review_effort,
                    impl_review_speed: 'fast'
                  },
                  sources: {
                    impl_review_model: 'workspace',
                    impl_review_effort: 'workspace',
                    impl_review_speed: 'workspace'
                  },
                  route: metadata.route,
                  reused: attempt_id === 'retry'
                },
                'fixture',
                attempt_id,
                { id: 'fixture', metadata }
              )
            : {};
        const job = promisify(execFile)('python3', [...args, ...flags], {
          cwd,
          env: { ...env, BDUI_ATTEMPT_ID: attempt_id, ...recommendation },
          encoding: 'utf8',
          timeout: 10000
        });
        job.child.stdin?.end(
          JSON.stringify({
            id: 'fixture',
            metadata,
            labels: ['complex'],
            spec_id: 'design.md'
          })
        );
        const result = await job.catch((error) => {
          throw Error(attempt_id + ' ' + error.stdout, { cause: error });
        });
        return JSON.parse(result.stdout);
      }
      const before = calls;

      const first = await invoke(
        ['--author-runtime', 'agy', '--author-runtime', 'codex'],
        'initial'
      );
      const step = gate === 'implementation' ? 'impl' : gate;
      metadata[step + '_review_selection'] = {
        ...first.review_selection,
        anchor,
        round: 1
      };
      const projected = reviewSelections({ metadata });
      if (review_model === 'opus') {
        metadata.review_authorship.implementation.push({
          ...revision,
          previous: anchor,
          anchor: 'c'.repeat(40)
        });
        expect(reviewSelections({ metadata })).toEqual([]);
      }
      const resumed = await invoke([], 'retry');

      expect(first.review_selection).toMatchObject({
        gate,
        model_token: 'opus',
        model_source: review_model === 'auto' ? 'auto' : 'workspace_kv',
        effort_source: review_effort === 'auto' ? 'auto' : 'workspace_kv',
        quota: review_model === 'auto' ? 'available' : 'not_checked'
      });
      expect(projected).toMatchObject([
        { ...first.review_selection, anchor, round: 1 }
      ]);
      expect(JSON.stringify(projected)).not.toContain('fixture-private');
      expect(resumed.review_selection).toEqual(first.review_selection);
      expect(resumed.speed).toEqual(first.speed);
      expect(calls - before).toBe(review_model === 'auto' ? 1 : 0);
    }
  } finally {
    server.close();
    removeTempDir(cwd);
  }
}, 30000);
