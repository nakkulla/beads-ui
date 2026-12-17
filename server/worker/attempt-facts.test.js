import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  buildAttemptFacts,
  buildScriptCalls,
  conversationResultFormat,
  extractWorkerPitfalls,
  resolveDotfilesRoot,
  resolveReviewerPreset,
  resolveSelectorInputs,
  resultPublisherPath,
  shellQuote,
  workflowReferencePath,
  workflowScriptDir
} from './attempt-facts.js';
import { resultRecordEnv } from './result-record.js';
import { resolveCatalog } from './runner-catalog.js';
import { applyPreamble } from './runner/preamble.js';

const HOME = '/home/tester';
const SCRIPTS = workflowScriptDir(HOME);

describe('workflow reference lookup', () => {
  test.for([
    {
      runtime: /** @type {const} */ ('claude'),
      directory: '.claude/skills/workflow'
    },
    {
      runtime: /** @type {const} */ ('codex'),
      directory: '.codex/skills/workflow'
    },
    {
      runtime: /** @type {const} */ ('agy'),
      directory: '.gemini/config/skills/workflow'
    }
  ])(
    'prefers the $runtime install',
    ({ runtime, directory }, { onTestFinished }) => {
      const home_dir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'workflow-reference-')
      );
      onTestFinished(() => removeTempDir(home_dir));
      const file = 'worker-conversation-entry.md';
      for (const install of [
        '.claude/skills/workflow',
        '.codex/skills/workflow',
        '.gemini/config/skills/workflow'
      ]) {
        const references = path.join(home_dir, install, 'references');
        fs.mkdirSync(references, { recursive: true });
        fs.writeFileSync(path.join(references, file), '');
      }

      const result = workflowReferencePath(runtime, file, home_dir);

      expect(result).toBe(path.join(home_dir, directory, 'references', file));
    }
  );

  test('uses another install when the opening runtime has no reference', ({
    onTestFinished
  }) => {
    const home_dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'workflow-reference-')
    );
    onTestFinished(() => removeTempDir(home_dir));
    const file = 'spec-authoring-conversation.md';
    const references = path.join(home_dir, '.codex/skills/workflow/references');
    fs.mkdirSync(references, { recursive: true });
    fs.writeFileSync(path.join(references, file), '');

    const result = workflowReferencePath('agy', file, home_dir);

    expect(result).toBe(path.join(references, file));
  });

  test('returns the workflow reference name when no install has the file', ({
    onTestFinished
  }) => {
    const home_dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'workflow-reference-')
    );
    onTestFinished(() => removeTempDir(home_dir));
    const file = 'spec-authoring-conversation.md';

    const result = workflowReferencePath('claude', file, home_dir);

    expect(result).toBe(
      'workflow 스킬의 `references/spec-authoring-conversation.md`'
    );
  });
});

const REFERENCES = {
  [path.join(SCRIPTS, '../references/execution-spec-backed.md')]: [
    '## Attempt continuation',
    '## Staleness re-review',
    '## Selector and dispatch',
    '## Prerequisite gate'
  ].join('\n'),
  [path.join(SCRIPTS, '../references/execution-common.md')]:
    '## Push safety\n## 탐색 지도 (recommended)',
  [path.join(SCRIPTS, '../references/execution-quick-fix.md')]:
    '## quick_fix landing',
  [path.join(SCRIPTS, '../references/finishing.md')]: [
    '## Final PR delivery',
    '## Merge tail',
    '### Worker-dispatched quick_fix',
    '### No-change close (refuted or no-delta)',
    '## Terminal result line',
    '## Completion report'
  ].join('\n'),
  [path.join(SCRIPTS, '../references/unattended-waits.md')]: '# Waits'
};

const SPLIT_REFERENCES = {
  ...REFERENCES,
  [path.join(SCRIPTS, '../references/execution-spec-backed.md')]:
    '## Staleness re-review',
  [path.join(SCRIPTS, '../references/execution-dispatch.md')]:
    '## Selector and dispatch\n## Attempt continuation',
  [path.join(SCRIPTS, '../references/execution-worker-lane.md')]:
    '## Worker lane placement\n## Prerequisite gate',
  [path.join(SCRIPTS, '../references/finishing.md')]: [
    '## Final PR delivery',
    '## Merge tail',
    '### Worker-dispatched quick_fix',
    '### No-change close (refuted or no-delta)'
  ].join('\n'),
  [path.join(SCRIPTS, '../references/completion-report.md')]:
    '## Terminal result line\n## Completion report'
};

/**
 * A filesystem stub over an explicit path→content map. Any path outside the map
 * is absent, which is what makes every fail-quiet case expressible.
 *
 * @param {Record<string, string>} files
 */
function fakeFs(files) {
  return {
    readdirSync: (/** @type {string} */ p) =>
      Object.keys(files)
        .filter((file) => path.dirname(file) === p)
        .map((file) => path.basename(file)),
    existsSync: (/** @type {string} */ p) =>
      Object.prototype.hasOwnProperty.call(files, p),
    readFileSync: (/** @type {string} */ p) => {
      if (!Object.prototype.hasOwnProperty.call(files, p)) {
        throw new Error(`ENOENT: ${p}`);
      }
      return files[p];
    },
    realpathSync: (/** @type {string} */ p) => {
      if (!Object.prototype.hasOwnProperty.call(files, p)) {
        throw new Error(`ENOENT: ${p}`);
      }
      return files[p];
    }
  };
}

/** The pinned execution-defaults shape the reviewer preset reads. */
const PINNED_DEFAULTS = {
  supported: true,
  digest: 'abc123',
  session: {
    review: {
      default: 'codex',
      reviewers: {
        codex: { model: 'gpt-5.6-sol', effort: 'xhigh' },
        opus: { model: 'opus', effort: 'high' }
      }
    }
  }
};

/**
 * @param {Object} [over]
 * @returns {any}
 */
function factsInput(over = {}) {
  return {
    attempt_id: 'att-1',
    bead_id: 'UI-1',
    route: 'spec_backed',
    worktree: '/repo/.worktrees/UI-1',
    controller_runtime: 'claude',
    quickfix_lane: false,
    base: { remote: 'origin', branch: 'main', sha: 'a'.repeat(40) },
    remote_tip: null,
    node_modules: 'ok',
    bead_status: 'in_progress',
    claimed_by_worker: true,
    bead_values: null,
    kv_values: null,
    ...over
  };
}

describe('worker/attempt-facts pitfall section (spec D1)', () => {
  test('extracts the section body up to the next level-2 heading', () => {
    const markdown = [
      '# Agents',
      '',
      '## Worker pitfalls',
      '',
      '- zsh: 글롭은 따옴표',
      '- pipefail',
      '',
      '## Post-Merge',
      '',
      '- 다른 절'
    ].join('\n');

    expect(extractWorkerPitfalls(markdown)).toBe(
      '- zsh: 글롭은 따옴표\n- pipefail'
    );
  });

  test('returns null when the file carries no such section', () => {
    expect(
      extractWorkerPitfalls('# Agents\n\n## Coding Standards\n')
    ).toBeNull();
  });

  test('returns null for a non-string input', () => {
    expect(extractWorkerPitfalls(null)).toBeNull();
  });
});

describe('worker/attempt-facts selector inputs (spec D1)', () => {
  test('prefers the bead layer over the workspace kv layer', () => {
    const resolved = resolveSelectorInputs(
      { impl_runtime: 'codex' },
      { impl_runtime: 'claude', impl_model: 'sol' }
    );

    expect(resolved.slice(0, 2)).toEqual([
      { key: 'impl_runtime', value: 'codex', source: 'bead' },
      { key: 'impl_model', value: 'sol', source: 'workspace_kv' }
    ]);
  });

  test('reports an absent key with a null source', () => {
    const resolved = resolveSelectorInputs(null, null);

    expect(resolved).toEqual([
      { key: 'impl_runtime', value: null, source: null },
      { key: 'impl_model', value: null, source: null },
      { key: 'impl_effort', value: null, source: null },
      { key: 'impl_speed', value: null, source: null },
      { key: 'impl_dispatch', value: null, source: null }
    ]);
  });
});

/**
 * A pinned projection whose codex reviewer names a catalog alias.
 *
 * @param {string} alias
 */
function aliasDefaults(alias) {
  return {
    supported: true,
    digest: null,
    session: {
      review: {
        default: 'codex',
        reviewers: { codex: { model: alias, effort: 'xhigh' } }
      },
      implementation: {
        model_catalog: { claude: ['opus'], codex: { sol: 'gpt-6-sol' } }
      }
    }
  };
}

describe('worker/attempt-facts reviewer preset (spec D1)', () => {
  test('resolves the quick fix reviewer preset from the quick fix kv key first', async () => {
    const input = factsInput({
      route: 'quick_fix',
      kv_values: {
        quick_fix_impl_review_model: 'opus',
        impl_review_model: 'codex'
      }
    });
    const deps = {
      homeDir: HOME,
      fs: fakeFs({}),
      loadDefaults: () => PINNED_DEFAULTS
    };

    const quick_fix = await buildAttemptFacts(input, deps);
    const pinned = await buildAttemptFacts(
      { ...input, bead_values: { impl_review_model: 'codex' } },
      deps
    );
    const general = await buildAttemptFacts(
      { ...input, route: 'spec_backed' },
      deps
    );

    expect(quick_fix.reviewer_preset?.token).toBe('opus');
    expect(pinned.reviewer_preset?.token).toBe('codex');
    expect(general.reviewer_preset?.token).toBe('codex');
  });
  test('takes the reviewer effort from the selector layers before the preset', async () => {
    const deps = {
      homeDir: HOME,
      fs: fakeFs({}),
      loadDefaults: () => PINNED_DEFAULTS
    };
    const kv_values = {
      impl_review_model: 'codex',
      impl_review_effort: 'high',
      quick_fix_impl_review_effort: 'medium'
    };

    const general = await buildAttemptFacts(factsInput({ kv_values }), deps);
    const quick_fix = await buildAttemptFacts(
      factsInput({ route: 'quick_fix', kv_values }),
      deps
    );
    const pinned = await buildAttemptFacts(
      factsInput({ kv_values, bead_values: { impl_review_effort: 'low' } }),
      deps
    );

    expect(general.reviewer_preset).toMatchObject({
      token: 'codex',
      effort: 'high',
      effort_source: 'workspace_kv'
    });
    expect(quick_fix.reviewer_preset?.effort).toBe('medium');
    expect(pinned.reviewer_preset).toMatchObject({
      effort: 'low',
      effort_source: 'bead'
    });
  });

  test('keeps the preset effort when the effort override is not a valid effort', async () => {
    const deps = {
      homeDir: HOME,
      fs: fakeFs({}),
      loadDefaults: () => PINNED_DEFAULTS
    };

    const invalid_bead = await buildAttemptFacts(
      factsInput({
        bead_values: { impl_review_effort: 'max' },
        kv_values: { impl_review_effort: 'high' }
      }),
      deps
    );
    const invalid_scoped = await buildAttemptFacts(
      factsInput({
        route: 'quick_fix',
        kv_values: {
          quick_fix_impl_review_effort: 'max',
          impl_review_effort: 'high'
        }
      }),
      deps
    );

    expect(invalid_bead.reviewer_preset).toEqual({
      token: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      digest: 'abc123'
    });
    expect(invalid_scoped.reviewer_preset?.effort).toBe('high');
  });

  test('falls back to the pinned default reviewer token', () => {
    expect(resolveReviewerPreset({}, PINNED_DEFAULTS)).toEqual({
      token: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      digest: 'abc123'
    });
  });

  test('prefers the bead token over the kv token', () => {
    expect(
      resolveReviewerPreset({ bead: 'opus', kv: 'codex' }, PINNED_DEFAULTS)
    ).toMatchObject({ token: 'opus', model: 'opus', effort: 'high' });
  });

  test('returns null for a token the pinned table does not name', () => {
    expect(
      resolveReviewerPreset({ bead: 'astra' }, PINNED_DEFAULTS)
    ).toBeNull();
  });

  test('returns null when the pinned copy failed to load', () => {
    expect(resolveReviewerPreset({}, { supported: false })).toBeNull();
  });

  test('resolves an aliased reviewer model through the pinned catalog', () => {
    const defaults = aliasDefaults('sol');

    const preset = resolveReviewerPreset({}, defaults);

    expect(preset?.model).toBe('gpt-6-sol');
  });

  test('keeps an alias the pinned catalog does not name', () => {
    const defaults = aliasDefaults('nova');

    const preset = resolveReviewerPreset({}, defaults);

    expect(preset?.model).toBe('nova');
  });

  test('resolves an aliased reviewer model through the runtime catalog', () => {
    const defaults = {
      supported: true,
      digest: null,
      session: {
        review: {
          default: 'codex',
          reviewers: { codex: { model: 'sol', effort: 'xhigh' } }
        },
        implementation: {
          model_catalog: {
            claude: ['opus'],
            codex: { families: ['sol'], resolve: 'codex_cli_latest_v2' }
          }
        }
      }
    };
    const catalog = resolveCatalog({ warn: () => {} });

    const preset = resolveReviewerPreset({}, defaults, catalog);

    expect(preset?.model).toBe('gpt-6.1-sol');
  });
});

describe('worker/attempt-facts dotfiles root (spec D1)', () => {
  test('reads the git root of the installed skill realpath', async () => {
    /** @type {Array<{ args: string[], cwd: string|undefined }>} */
    const calls = [];

    const root = await resolveDotfilesRoot({
      homeDir: HOME,
      fs: {
        realpathSync: () => '/dotfiles/.worktrees/deploy/src/skills/workflow'
      },
      run: async (args, options) => {
        calls.push({ args, cwd: options.cwd });
        return { code: 0, stdout: '/dotfiles/.worktrees/deploy\n', stderr: '' };
      }
    });

    expect(root).toBe('/dotfiles/.worktrees/deploy');
    expect(calls).toEqual([
      {
        args: ['rev-parse', '--show-toplevel'],
        cwd: '/dotfiles/.worktrees/deploy/src/skills/workflow'
      }
    ]);
  });

  test('reads the codex install first for a codex runner and falls back to claude', async () => {
    /** @type {string[]} */
    const asked = [];
    const root = await resolveDotfilesRoot({
      homeDir: HOME,
      runner: 'codex',
      fs: {
        realpathSync: (p) => {
          asked.push(p);
          if (p.includes('/.codex/')) throw new Error('ENOENT');
          return '/dotfiles/.worktrees/deploy/src/skills/workflow';
        }
      },
      run: async () => ({
        code: 0,
        stdout: '/dotfiles/.worktrees/deploy\n',
        stderr: ''
      })
    });

    expect(root).toBe('/dotfiles/.worktrees/deploy');
    expect(asked).toEqual([
      path.join(HOME, '.codex', 'skills', 'workflow'),
      path.join(HOME, '.claude', 'skills', 'workflow')
    ]);
  });

  test('returns null when the skill link cannot be resolved', async () => {
    const root = await resolveDotfilesRoot({
      homeDir: HOME,
      fs: {
        realpathSync: () => {
          throw new Error('ENOENT');
        }
      },
      run: async () => ({ code: 0, stdout: '/x\n', stderr: '' })
    });

    expect(root).toBeNull();
  });

  test('returns null on a nonzero git exit', async () => {
    const root = await resolveDotfilesRoot({
      homeDir: HOME,
      fs: { realpathSync: () => '/somewhere' },
      run: async () => ({ code: 128, stdout: '', stderr: 'not a git repo' })
    });

    expect(root).toBeNull();
  });
});

describe('worker/attempt-facts skill paths (UI-wi12)', () => {
  test("resolves the script dir under the runner's own runtime home", () => {
    expect(workflowScriptDir(HOME)).toBe(
      path.join(HOME, '.claude', 'skills', 'workflow', 'scripts')
    );
    expect(workflowScriptDir(HOME, 'codex')).toBe(
      path.join(HOME, '.codex', 'skills', 'workflow', 'scripts')
    );
  });
});

describe('worker/attempt-facts script calls (spec D1)', () => {
  test.each(/** @type {const} */ (['claude', 'codex']))(
    'preserves the workflow judgment handoff in the %s preamble',
    async (controller_runtime) => {
      const script_dir = workflowScriptDir(HOME, controller_runtime);
      const reference_path = path.join(
        script_dir,
        '../references/execution-spec-backed.md'
      );
      const facts = await buildAttemptFacts(
        factsInput({ controller_runtime }),
        {
          homeDir: HOME,
          fs: fakeFs({
            [path.join(script_dir, 'stale-rereview-inputs.py')]: '',
            [reference_path]: '## Staleness re-review\n## Selector and dispatch'
          })
        }
      );

      const { system_prompt } = applyPreamble('작업을 완료하라.', {
        attempt_facts: facts,
        runtime: controller_runtime
      });

      expect(
        facts.stage_reads.find((read) => read.stage === '재검토')?.command
      ).toBe(
        `sed -n '/^## Staleness re-review$/,/^## Selector and dispatch$/p' ${reference_path}`
      );
      expect(facts.scripts).toEqual([]);
      expect(system_prompt).toContain(reference_path);
      expect(system_prompt).not.toContain('stale-rereview-inputs.py');
      expect(system_prompt).toContain(
        '입력 전체를 파일에 저장한 뒤 로컬에서 파싱'
      );
      expect(system_prompt).toContain('Staleness re-review');
      expect(system_prompt).toContain('needs_judgment');
      expect(system_prompt).toContain('verdict_draft_blockers');
      expect(system_prompt).not.toContain('스스로 판정을 다시 만들지 않는다');
    }
  );

  test.each([
    'stale-rereview-inputs.py',
    '../references/execution-spec-backed.md'
  ])('omits stale guidance when only %s is installed', (installed_path) => {
    const calls = buildScriptCalls(
      {
        ...factsInput(),
        remote: 'origin',
        branch: 'main',
        base_sha: null
      },
      {
        script_dir: SCRIPTS,
        fs: fakeFs({ [path.join(SCRIPTS, installed_path)]: '' })
      }
    );

    expect(calls).toEqual([]);
  });

  test('names the attempt runner as the selector controller runtime', () => {
    const calls = buildScriptCalls(
      {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        route: 'spec_backed',
        worktree: '/repo/.worktrees/UI-1',
        controller_runtime: 'codex',
        quickfix_lane: false,
        remote: 'origin',
        branch: 'main',
        base_sha: 'a'.repeat(40)
      },
      {
        script_dir: SCRIPTS,
        fs: fakeFs({ [path.join(SCRIPTS, 'impl-selector.py')]: '' })
      }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].command).toContain('--controller-runtime codex');
  });

  test('omits a script whose file is not installed', () => {
    const calls = buildScriptCalls(
      {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        route: 'spec_backed',
        worktree: '/repo/.worktrees/UI-1',
        controller_runtime: 'claude',
        quickfix_lane: false,
        remote: 'origin',
        branch: 'main',
        base_sha: null
      },
      { script_dir: SCRIPTS, fs: fakeFs({}) }
    );

    expect(calls).toEqual([]);
  });

  test('adds the report template line only when the script accepts it', () => {
    const report = path.join(SCRIPTS, 'check-completion-report.py');

    const without_template = buildScriptCalls(
      {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        route: null,
        worktree: null,
        controller_runtime: 'claude',
        quickfix_lane: false,
        remote: null,
        branch: null,
        base_sha: null
      },
      { script_dir: SCRIPTS, fs: fakeFs({ [report]: 'no such option' }) }
    );
    const with_template = buildScriptCalls(
      {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        route: null,
        worktree: null,
        controller_runtime: 'claude',
        quickfix_lane: false,
        remote: null,
        branch: null,
        base_sha: null
      },
      {
        script_dir: SCRIPTS,
        fs: fakeFs({ [report]: 'parser.add_argument("--template")' })
      }
    );

    expect(without_template).toHaveLength(1);
    expect(with_template).toHaveLength(2);
    expect(with_template[1].command).toContain(
      '--template --lane worker --identifier att-1'
    );
  });

  test('adds the landing script only for the quick_fix lane', () => {
    const files = fakeFs({ [path.join(SCRIPTS, 'land-quick-fix.py')]: '' });
    const input = {
      attempt_id: 'att-1',
      bead_id: 'UI-1',
      route: 'quick_fix',
      worktree: '/repo/.worktrees/UI-1',
      controller_runtime: 'claude',
      remote: 'origin',
      branch: 'main',
      base_sha: 'b'.repeat(40)
    };

    const lane = buildScriptCalls(
      { ...input, quickfix_lane: true },
      { script_dir: SCRIPTS, fs: files }
    );
    const ordinary = buildScriptCalls(
      { ...input, quickfix_lane: false },
      { script_dir: SCRIPTS, fs: files }
    );

    expect(lane).toHaveLength(1);
    expect(lane[0].command).toContain('--remote origin --base main');
    expect(lane[0].command).toContain("--message '<커밋 메시지>'");
    expect(ordinary).toEqual([]);
  });

  test('quotes a worktree path that carries a space', () => {
    const calls = buildScriptCalls(
      {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        route: 'spec_backed',
        worktree: '/Users/me/My Repo/.worktrees/UI-1',
        controller_runtime: 'claude',
        quickfix_lane: false,
        remote: 'origin',
        branch: 'main',
        base_sha: null
      },
      {
        script_dir: SCRIPTS,
        fs: fakeFs({ [path.join(SCRIPTS, 'impl-selector.py')]: '' })
      }
    );

    expect(calls[0].command).toContain(
      "--repo '/Users/me/My Repo/.worktrees/UI-1' --json"
    );
  });
});

describe('worker/attempt-facts shell quoting (spec D1)', () => {
  test('leaves a plain path bare', () => {
    expect(shellQuote('/home/tester/.claude/skills/x.py')).toBe(
      '/home/tester/.claude/skills/x.py'
    );
  });

  test('single-quotes a value with a space', () => {
    expect(shellQuote('/a b/c')).toBe("'/a b/c'");
  });

  test('escapes an embedded single quote', () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe('worker/attempt-facts collection (spec D1)', () => {
  test.each([
    {
      name: 'before split',
      files: REFERENCES,
      dispatch: 'execution-spec-backed.md',
      report: 'finishing.md'
    },
    {
      name: 'after split',
      files: SPLIT_REFERENCES,
      dispatch: 'execution-dispatch.md',
      report: 'completion-report.md'
    }
  ])('finds the same stages $name', async ({ files, dispatch, report }) => {
    const facts = await buildAttemptFacts(factsInput({ continuation: true }), {
      homeDir: HOME,
      fs: fakeFs(files)
    });

    expect(facts.stage_reads.map((read) => read.stage)).toEqual([
      '진입·선택·dispatch',
      '이어하기',
      'push 전',
      '인도',
      '종료 보고',
      '무인 대기'
    ]);
    expect(facts.stage_reads[0].command).toContain(`/references/${dispatch}`);
    expect(facts.stage_reads[1].command).toContain(`/references/${dispatch}`);
    expect(facts.stage_reads[4].command).toContain(`/references/${report}`);
  });

  test('omits a heading duplicated across different reference files', async () => {
    const files = {
      ...SPLIT_REFERENCES,
      [path.join(SCRIPTS, '../references/duplicate.md')]:
        '## Selector and dispatch'
    };

    const facts = await buildAttemptFacts(factsInput({ continuation: true }), {
      homeDir: HOME,
      fs: fakeFs(files)
    });

    expect(facts.stage_reads.map((read) => read.stage)).toEqual([
      '이어하기',
      'push 전',
      '인도',
      '종료 보고',
      '무인 대기'
    ]);
  });

  test('ignores matching headings outside markdown reference files', async () => {
    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: fakeFs({
        ...SPLIT_REFERENCES,
        [path.join(SCRIPTS, '../references/duplicate.txt')]:
          '## Selector and dispatch'
      })
    });

    expect(facts.stage_reads[0].stage).toBe('진입·선택·dispatch');
  });

  test('reads nested content through the next same-level heading in a renamed file', async () => {
    const home_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attempt-facts-'));
    const reference_dir = path.join(
      workflowScriptDir(home_dir),
      '../references'
    );
    const file = path.join(reference_dir, "renamed 'reference.md");
    const content = [
      '## Before',
      'excluded before',
      '## Selector and dispatch',
      'included',
      '### Nested',
      'nested body',
      "## Next [literal].* / 'section'",
      'excluded after'
    ].join('\n');
    fs.mkdirSync(reference_dir, { recursive: true });
    fs.writeFileSync(file, content);
    try {
      const facts = await buildAttemptFacts(factsInput(), {
        homeDir: home_dir
      });

      const output = execFileSync(
        '/bin/sh',
        ['-c', facts.stage_reads[0].command],
        { encoding: 'utf8' }
      );

      expect(output).toBe(
        [
          '## Selector and dispatch',
          'included',
          '### Nested',
          'nested body',
          "## Next [literal].* / 'section'",
          ''
        ].join('\n')
      );
    } finally {
      removeTempDir(home_dir);
    }
  });

  test('keeps whole-file waits when the reference directory cannot be listed', async () => {
    const files = fakeFs(REFERENCES);
    files.readdirSync = () => {
      throw new Error('EACCES');
    };

    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: files
    });

    expect(facts.stage_reads.map((read) => read.stage)).toEqual(['무인 대기']);
  });

  test('adds continuation reading to a restarted attempt', async () => {
    const input = factsInput({ continuation: true });

    const facts = await buildAttemptFacts(input, {
      homeDir: HOME,
      fs: fakeFs(REFERENCES)
    });

    expect(facts.stage_reads).toHaveLength(6);
    expect(facts.stage_reads[1]).toEqual({
      stage: '이어하기',
      command: `sed -n '/^## Attempt continuation$/,/^## Staleness re-review$/p' ${path.join(SCRIPTS, '../references/execution-spec-backed.md')}`,
      note: null
    });
  });

  test.each([
    { route: 'quick_fix', quickfix_lane: false },
    { route: null, quickfix_lane: true }
  ])('collects Worker handoff readings for %j', async (over) => {
    const input = factsInput(over);

    const facts = await buildAttemptFacts(input, {
      homeDir: HOME,
      fs: fakeFs(REFERENCES)
    });

    expect(facts.stage_reads.map((read) => read.stage)).toEqual([
      '착지',
      '마무리',
      '종료 보고',
      '무인 대기'
    ]);
    expect(facts.stage_reads.slice(0, 2).map((read) => read.command)).toEqual([
      `sed -n '/^## quick_fix landing$/,$p' ${path.join(SCRIPTS, '../references/execution-quick-fix.md')}`,
      `sed -n '/^### Worker-dispatched quick_fix$/,/^### No-change close (refuted or no-delta)$/p' ${path.join(SCRIPTS, '../references/finishing.md')}`
    ]);
  });

  test.each(['missing', 'duplicate', 'partial', 'absent file'])(
    'omits only the affected read for a %s start heading',
    async (kind) => {
      const file = path.join(SCRIPTS, '../references/execution-common.md');
      const files = { ...REFERENCES };
      files[file] =
        kind === 'duplicate'
          ? '## Push safety\n## Push safety'
          : kind === 'partial'
            ? ' ## Push safety\n## Push safety suffix'
            : '';
      if (kind === 'absent file') {
        delete files[file];
      }

      const facts = await buildAttemptFacts(factsInput(), {
        homeDir: HOME,
        fs: fakeFs(files)
      });

      expect(facts.stage_reads.map((read) => read.stage)).toEqual([
        '진입·선택·dispatch',
        '인도',
        '종료 보고',
        '무인 대기'
      ]);
    }
  );

  test('reads to EOF when the end heading is missing', async () => {
    const file = path.join(SCRIPTS, '../references/execution-common.md');

    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: fakeFs({ [file]: '## Push safety' })
    });

    expect(facts.stage_reads).toEqual([
      {
        stage: 'push 전',
        command: `sed -n '/^## Push safety$/,$p' ${file}`,
        note: null
      }
    ]);
  });

  test('omits unreadable reference files', async () => {
    const fs = {
      existsSync: () => true,
      readFileSync: () => {
        throw new Error('EACCES');
      }
    };

    const facts = await buildAttemptFacts(factsInput(), { homeDir: HOME, fs });

    expect(facts.stage_reads).toEqual([]);
  });

  test('keeps common readings for an unknown route', async () => {
    const input = factsInput({ route: null });

    const facts = await buildAttemptFacts(input, {
      homeDir: HOME,
      fs: fakeFs(REFERENCES)
    });

    expect(facts.stage_reads.map((read) => read.stage)).toEqual([
      '종료 보고',
      '무인 대기'
    ]);
  });

  test('collects the five first-attempt stage reads', async () => {
    const input = factsInput();

    const facts = await buildAttemptFacts(input, {
      homeDir: HOME,
      fs: fakeFs(REFERENCES)
    });

    expect(facts.stage_reads).toEqual([
      {
        stage: '진입·선택·dispatch',
        command: `sed -n '/^## Selector and dispatch$/,/^## Prerequisite gate$/p' ${path.join(SCRIPTS, '../references/execution-spec-backed.md')}`,
        note: null
      },
      {
        stage: 'push 전',
        command: `sed -n '/^## Push safety$/,/^## 탐색 지도 (recommended)$/p' ${path.join(SCRIPTS, '../references/execution-common.md')}`,
        note: null
      },
      {
        stage: '인도',
        command: `sed -n '/^## Final PR delivery$/,/^## Merge tail$/p' ${path.join(SCRIPTS, '../references/finishing.md')}`,
        note: null
      },
      {
        stage: '종료 보고',
        command: `sed -n '/^## Terminal result line$/,/^## Completion report$/p' ${path.join(SCRIPTS, '../references/finishing.md')} && sed -n '/^## Completion report$/,$p' ${path.join(SCRIPTS, '../references/finishing.md')}`,
        note: null
      },
      {
        stage: '무인 대기',
        command: `cat ${path.join(SCRIPTS, '../references/unattended-waits.md')}`,
        note: null
      }
    ]);
  });

  test('formats the base as remote/branch@sha', async () => {
    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: fakeFs({})
    });

    expect(facts.base).toBe(`origin/main@${'a'.repeat(40)}`);
  });

  test('drops the remote prefix for a local-only base', async () => {
    const facts = await buildAttemptFacts(
      factsInput({
        base: { remote: null, branch: 'trunk', sha: 'c'.repeat(40) }
      }),
      { homeDir: HOME, fs: fakeFs({}) }
    );

    expect(facts.base).toBe(`trunk@${'c'.repeat(40)}`);
  });

  test('omits the base entirely when no sha was resolved', async () => {
    const facts = await buildAttemptFacts(
      factsInput({ base: { remote: 'origin', branch: 'main', sha: null } }),
      { homeDir: HOME, fs: fakeFs({}) }
    );

    expect(facts.base).toBeNull();
  });

  test('leaves dotfiles_root and workflow_python null without a resolver', async () => {
    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: fakeFs({})
    });

    expect({
      dotfiles_root: facts.dotfiles_root,
      workflow_python: facts.workflow_python
    }).toEqual({ dotfiles_root: null, workflow_python: null });
  });

  test('reports workflow_python only when the venv path exists', async () => {
    const present = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      resolveDotfilesRoot: async () => '/dotfiles',
      fs: fakeFs({ '/dotfiles/.venv/bin/python': '' })
    });
    const absent = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      resolveDotfilesRoot: async () => '/dotfiles',
      fs: fakeFs({})
    });

    expect(present.workflow_python).toBe('/dotfiles/.venv/bin/python');
    expect(absent.workflow_python).toBeNull();
  });

  test('keeps dotfiles_root null when the resolver throws', async () => {
    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      resolveDotfilesRoot: async () => {
        throw new Error('git missing');
      },
      fs: fakeFs({})
    });

    expect(facts.dotfiles_root).toBeNull();
  });

  test('carries the target repo Worker pitfalls section', async () => {
    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: fakeFs({
        '/repo/.worktrees/UI-1/AGENTS.md':
          '# Agents\n\n## Worker pitfalls\n\n- pipefail\n\n## 그다음\n'
      })
    });

    expect(facts.pitfalls).toBe('- pipefail');
  });

  test('resolves the reviewer preset from the pinned copy', async () => {
    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: fakeFs({}),
      loadDefaults: () => PINNED_DEFAULTS
    });

    expect(facts.reviewer_preset).toEqual({
      token: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      digest: 'abc123'
    });
  });

  test('keeps the reviewer preset null when the pin cannot be read', async () => {
    const facts = await buildAttemptFacts(factsInput(), {
      homeDir: HOME,
      fs: fakeFs({}),
      loadDefaults: () => {
        throw new Error('pin unreadable');
      }
    });

    expect(facts.reviewer_preset).toBeNull();
  });
});

test('resolves the Antigravity publisher in its installed workflow skill', () => {
  const publisher = resultPublisherPath('agy', HOME);

  expect(publisher).toBe(
    path.join(
      HOME,
      '.gemini',
      'config',
      'skills',
      'workflow',
      'scripts',
      'workflow-result.py'
    )
  );
});

test.each([
  [true, true],
  [true, false],
  [true, undefined],
  [true, 1],
  [true, 'true'],
  [false, true],
  ['true', true],
  [null, true]
])(
  'pins only boolean prerequisite support from v1 (%j, %j)',
  async (flag, check) => {
    const home_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-'));
    onTestFinished(() => removeTempDir(home_dir));
    const publisher = resultPublisherPath('codex', home_dir);
    fs.mkdirSync(path.dirname(publisher), { recursive: true });
    fs.writeFileSync(
      publisher,
      `print('${JSON.stringify({ result_record_versions: [1], prerequisite_handoff: flag, prerequisite_check: check })}')`
    );

    const format = await conversationResultFormat({
      runner: 'codex',
      row: 'UI-one',
      implementation: true,
      home_dir,
      getConfig: () => ({})
    });

    expect(resultRecordEnv(format)).toEqual({
      WORKFLOW_RESULT_RECORD_VERSION: '1',
      WORKFLOW_RESULT_ROW: 'UI-one',
      ...(flag === true ? { WORKFLOW_PREREQUISITE_HANDOFF: '1' } : {}),
      ...(flag === true && check === true
        ? { WORKFLOW_PREREQUISITE_CHECK: '1' }
        : {})
    });
  }
);

test('negotiates version 1 from an Antigravity-only installation', async ({
  onTestFinished
}) => {
  const home_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-publisher-'));
  onTestFinished(() => removeTempDir(home_dir));
  const scripts = path.join(home_dir, '.gemini/config/skills/workflow/scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(
    path.join(scripts, 'workflow-result.py'),
    `import sys
assert sys.argv[1:] == ["--capabilities"]
print('{"result_record_versions":[1]}')`
  );

  const format = await conversationResultFormat({
    runner: 'agy',
    row: 'UI-one',
    home_dir,
    getConfig: () => ({})
  });

  expect(format).toEqual({
    result_record_version: 1,
    result_record_row: 'UI-one'
  });
});
