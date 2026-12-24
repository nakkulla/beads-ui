import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { afterEach, describe, expect, test } from 'vitest';
import { pinnedCodexFamilies } from './codex-model-list.js';
import {
  CODEX_FAMILIES as CATALOG_CODEX_FAMILIES,
  builtinCatalog
} from './runner-catalog.js';
import { agyConversationArgs, agySpec } from './runner/agy.js';
import { claudeSpec } from './runner/claude.js';
import { codexSpec } from './runner/codex.js';
import { sessionLaneCommandArgs } from './session-lane.js';
import {
  CHECK_IDS,
  CLAUDE_GIT_WATCH,
  CLAUDE_PINNED_MODELS,
  CLI_SURFACES,
  CODEX_FAMILIES,
  main
} from './tool-dependents-check.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..'
);
const BEAD = { id: 'UI-1', prompt: 'task' };
const MACH_O_MAGIC = Buffer.from([0xcf, 0xfa, 0xed, 0xfe]);
const CANDIDATE_ENV = {
  PATH: '/usr/bin',
  TOOL_CANDIDATE_BIN: '/candidate/codex',
  TOOL_CANDIDATE_HOME: '/candidate/home'
};
const EXECUTION_DEFAULTS = {
  review: {
    reviewers: {
      astra: { model: 'astra' },
      codex: { model: 'sol' },
      opus: { model: 'opus' }
    }
  },
  implementation: {
    model_catalog: { codex: { families: ['astra', 'sol', 'terra', 'luna'] } }
  }
};

/** @type {Array<{ name: string, models: unknown[], expect: { errors: Record<string, string> } }>} */
const MODEL_LIST_CASES = JSON.parse(
  fs.readFileSync(
    new URL('./__fixtures__/codex-model-list-cases.json', import.meta.url),
    'utf8'
  )
);

// agy prints its help on stderr, and one flag's description names another flag.
const AGY_HELP = `Usage of agy:
  --conversation                  Resume a previous conversation by ID
  --dangerously-skip-permissions  Auto-approve all tool permission requests
  --effort                        Reasoning effort for the current CLI session
  -i                              Short alias for --prompt-interactive
  --input-format                  Input format; requires --output-format stream-json
  --model                         Model for the current CLI session
  --output-format                 Output format for print mode
  -p                              Short alias for --print
  --print                         Run a single prompt non-interactively

Available subcommands:
  help            Show help for subcommands
  models          List available models
`;

/** @type {string[]} */
const temp_dirs = [];

afterEach(() => {
  for (const dir of temp_dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * @param {string} name
 * @param {string|Buffer} content
 * @param {number} [mode]
 * @returns {string}
 */
function tempFile(name, content, mode = 0o644) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-dependents-check-'));
  temp_dirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode });
  return file;
}

/**
 * @param {string} id
 * @param {object} [options]
 * @returns {Promise<{ code: number, stdout: string }>}
 */
async function runCheck(id, options = {}) {
  let stdout = '';
  const code = await main([id], {
    env: { HOME: '/home/user', PATH: '/usr/bin' },
    write: (/** @type {string} */ text) => {
      stdout += text;
    },
    warn: () => {},
    ...options
  });
  return { code, stdout };
}

/**
 * A clap-style help page.
 *
 * @param {{ flags: string[], commands?: string[] }} surface
 * @returns {string}
 */
function clapHelp(surface) {
  const commands = surface.commands ?? [];
  return [
    'Usage: codex [OPTIONS]',
    '',
    ...(commands.length > 0
      ? ['Commands:', ...commands.map((name) => `  ${name}  Runs it`), '']
      : []),
    'Options:',
    ...surface.flags.map((flag) => `      ${flag} <VALUE>\n          Text`),
    '  -h, --help'
  ].join('\n');
}

/**
 * A codex whose help pages list the declared surfaces, with some replaced.
 *
 * @param {Record<string, { flags: string[], commands?: string[] }|Error>} [replaced]
 */
function fakeCodex(replaced = {}) {
  return async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
    const name = ['codex', ...args.slice(0, -1)].join(' ');
    const surface = replaced[name] ?? CLI_SURFACES.codex[name];
    if (surface instanceof Error) {
      throw surface;
    }
    return { stdout: clapHelp(surface), stderr: '' };
  };
}

/**
 * @param {unknown} payload
 */
function fakeModelList(payload) {
  return async () => ({ stdout: JSON.stringify(payload), stderr: '' });
}

/**
 * @param {string} slug
 * @param {object} [fields]
 */
function listed(slug, fields = {}) {
  return { slug, visibility: 'list', multi_agent_version: 'v2', ...fields };
}

/**
 * @param {string[]} args
 * @returns {string[]}
 */
function flagTokens(args) {
  return args.filter((arg) => /^--?[A-Za-z][A-Za-z-]*$/.test(arg));
}

/**
 * @param {string[]} args
 * @returns {string}
 */
function codexSurface(args) {
  const words = ['codex'];
  for (const arg of args) {
    if (!['exec', 'resume', 'fork'].includes(arg)) {
      break;
    }
    words.push(arg);
  }
  return words.join(' ');
}

describe('flag checks', () => {
  test('passes when the help on stderr defines every flag and subcommand', async () => {
    const execFile = async () => ({ stdout: '', stderr: AGY_HELP });

    const result = await runCheck('agy-flags', { execFile });

    expect(result).toEqual({ code: 0, stdout: '' });
  });

  test('reports a removed flag that another description still mentions', async () => {
    const help = AGY_HELP.replace(/^ {2}--output-format .*\n/m, '');
    const execFile = async () => ({ stdout: '', stderr: help });

    const result = await runCheck('agy-flags', { execFile });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('agy --help does not list --output-format\n');
  });

  test('names the codex surface that lost a flag', async () => {
    const execFile = fakeCodex({
      'codex exec resume': {
        flags: CLI_SURFACES.codex['codex exec resume'].flags.filter(
          (flag) => flag !== '--json'
        )
      }
    });

    const result = await runCheck('codex-flags', { execFile });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      'codex exec resume --help does not list --json\n'
    );
  });

  test('reports a removed subcommand', async () => {
    const execFile = fakeCodex({
      'codex exec': {
        flags: CLI_SURFACES.codex['codex exec'].flags,
        commands: ['resume']
      }
    });

    const result = await runCheck('codex-flags', { execFile });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('codex exec --help does not list fork\n');
  });

  test('reports confirmed drift when another surface is unreadable', async () => {
    const execFile = fakeCodex({
      'codex fork': new Error('exit 2'),
      'codex debug': { flags: [], commands: ['app-server'] }
    });

    const result = await runCheck('codex-flags', { execFile });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('codex debug --help does not list models\n');
  });

  test.each([
    ['a missing binary', { code: 'ENOENT' }],
    ['a timeout', { killed: true, signal: 'SIGTERM' }],
    ['a refusing launcher', { code: 75 }]
  ])('reports %s as unavailable', async (_name, fields) => {
    const execFile = async () => {
      throw Object.assign(new Error('failed'), fields);
    };

    const result = await runCheck('claude-flags', { execFile });

    expect(result).toEqual({ code: 2, stdout: '' });
  });

  test('reports help without any option line as unavailable', async () => {
    const execFile = async () => ({ stdout: 'See the website.', stderr: '' });

    const result = await runCheck('claude-flags', { execFile });

    expect(result).toEqual({ code: 2, stdout: '' });
  });

  test('runs the candidate binary with its throwaway profile', async () => {
    /** @type {Array<{ file: string, home: string|undefined }>} */
    const calls = [];
    const codex = fakeCodex();
    const execFile = async (
      /** @type {string} */ file,
      /** @type {string[]} */ args,
      /** @type {{ env: NodeJS.ProcessEnv }} */ options
    ) => {
      calls.push({ file, home: options.env.CODEX_HOME });
      return codex(file, args);
    };

    await runCheck('codex-flags', {
      execFile,
      env: {
        PATH: '/usr/bin',
        CODEX_HOME: '/home/user/.codex',
        TOOL_CANDIDATE_BIN: '/candidate/codex',
        TOOL_CANDIDATE_HOME: '/candidate/home'
      }
    });

    expect(calls.length).toBeGreaterThan(0);
    expect(
      calls.every(
        ({ file, home }) =>
          file === '/candidate/codex' && home === '/candidate/home'
      )
    ).toBe(true);
  });

  test('reports an unknown check id as unavailable', async () => {
    const result = await runCheck('no-such-check');

    expect(result).toEqual({ code: 2, stdout: '' });
  });
});

describe('claude-pinned-models', () => {
  test('passes when the executable knows every pinned model', async () => {
    const file = tempFile(
      'claude',
      Buffer.concat([
        MACH_O_MAGIC,
        Buffer.from(`\0${CLAUDE_PINNED_MODELS.join('\0')}\0`)
      ]),
      0o755
    );

    const result = await runCheck('claude-pinned-models', {
      env: { PATH: '', TOOL_CANDIDATE_BIN: file }
    });

    expect(result).toEqual({ code: 0, stdout: '' });
  });

  test('finds a model id split across two read blocks', async () => {
    const block_bytes = 4 * 1024 * 1024;
    const content = Buffer.alloc(block_bytes + 1024);
    MACH_O_MAGIC.copy(content);
    CLAUDE_PINNED_MODELS.forEach((id, index) => {
      content.write(id, index === 0 ? block_bytes - 5 : 100 * index);
    });
    const file = tempFile('claude', content, 0o755);

    const result = await runCheck('claude-pinned-models', {
      env: { PATH: '', TOOL_CANDIDATE_BIN: file }
    });

    expect(result.code).toBe(0);
  });

  test('reports a pinned model the executable no longer knows', async () => {
    const file = tempFile(
      'claude',
      Buffer.concat([MACH_O_MAGIC, Buffer.from('claude-opus-4-8')]),
      0o755
    );

    const result = await runCheck('claude-pinned-models', {
      env: { PATH: path.dirname(file) }
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      'the claude executable does not contain claude-opus-4-6\n'
    );
  });

  test('skips an earlier PATH file that is not executable', async () => {
    const blocked = tempFile(
      'claude',
      Buffer.concat([
        MACH_O_MAGIC,
        Buffer.from(CLAUDE_PINNED_MODELS.join('\0'))
      ])
    );
    const installed = tempFile(
      'claude',
      Buffer.concat([MACH_O_MAGIC, Buffer.from('claude-opus-4-8')]),
      0o755
    );

    const result = await runCheck('claude-pinned-models', {
      env: {
        PATH: [blocked, installed].map(path.dirname).join(path.delimiter)
      }
    });

    expect(result).toEqual({
      code: 1,
      stdout: 'the claude executable does not contain claude-opus-4-6\n'
    });
  });

  test('reports a candidate that is not executable as unavailable', async () => {
    const file = tempFile(
      'claude',
      Buffer.concat([
        MACH_O_MAGIC,
        Buffer.from(CLAUDE_PINNED_MODELS.join('\0'))
      ])
    );

    const result = await runCheck('claude-pinned-models', {
      env: { PATH: '', TOOL_CANDIDATE_BIN: file }
    });

    expect(result).toEqual({ code: 2, stdout: '' });
  });

  test('reports a text wrapper as unavailable', async () => {
    const file = tempFile(
      'claude',
      '#!/bin/sh\nexec real-claude "$@"\n',
      0o755
    );

    const result = await runCheck('claude-pinned-models', {
      env: { PATH: '', TOOL_CANDIDATE_BIN: file }
    });

    expect(result).toEqual({ code: 2, stdout: '' });
  });
});

describe('codex model checks', () => {
  const ALL_FAMILIES = [
    listed('gpt-6.3-astra'),
    listed('gpt-6.2-sol'),
    listed('gpt-6.1-terra'),
    listed('gpt-6-luna')
  ];

  test('passes when every family has a selectable v2 model', async () => {
    const execFile = fakeModelList({ models: ALL_FAMILIES });

    const result = await runCheck('codex-model-list', { execFile });

    expect(result).toEqual({ code: 0, stdout: '' });
  });

  test.each([
    ['the account list of the installed copy', undefined, ['debug', 'models']],
    [
      'the bundled list of a candidate',
      CANDIDATE_ENV,
      ['debug', 'models', '--bundled']
    ]
  ])('reads %s', async (_name, env, expected_args) => {
    /** @type {string[][]} */
    const calls = [];
    const model_list = fakeModelList({ models: ALL_FAMILIES });
    const execFile = async (
      /** @type {string} */ _file,
      /** @type {string[]} */ args
    ) => {
      calls.push(args);
      return model_list();
    };

    await runCheck('codex-model-list', { execFile, ...(env ? { env } : {}) });

    expect(calls).toEqual([expected_args]);
  });

  test('reports the installed families whose only models are hidden or not v2', async () => {
    const execFile = fakeModelList({
      models: [
        listed('gpt-6.3-astra'),
        listed('gpt-6.2-sol'),
        listed('gpt-6.1-terra', { visibility: 'hide' }),
        listed('gpt-5.6-luna', { multi_agent_version: 'v1' })
      ]
    });

    const result = await runCheck('codex-model-list', { execFile });

    expect(result).toEqual({
      code: 1,
      stdout:
        'codex debug models does not resolve terra (codex_family_unavailable:terra), luna (codex_family_unavailable:luna)\n'
    });
  });

  test('leaves a family missing from the bundled list to the installed check', async () => {
    const execFile = fakeModelList({ models: ALL_FAMILIES.slice(1) });

    const result = await runCheck('codex-model-list', {
      execFile,
      env: CANDIDATE_ENV
    });

    expect(result).toEqual({ code: 2, stdout: '' });
  });

  test.each(
    MODEL_LIST_CASES.map((row) => /** @type {const} */ ([row.name, row]))
  )('agrees with the Worker on the list "%s"', async (_name, row) => {
    const execFile = fakeModelList({ models: row.models });

    const result = await runCheck('codex-model-list', { execFile });

    const unresolved = CODEX_FAMILIES.some((family) =>
      Object.hasOwn(row.expect.errors, family)
    );
    expect(result.code).toBe(unresolved ? 1 : 0);
  });

  test.each([
    ['codex-model-list', 'tie between 6 and 6.0', 'sol'],
    ['codex-model-list', 'duplicated slug', 'gpt-6-sol'],
    ['codex-review-models', 'tie between 6 and 6.0', 'sol'],
    ['codex-review-models', 'duplicated slug', 'gpt-6-sol']
  ])('makes %s report the ambiguous sol of "%s"', async (id, name, subject) => {
    const row = MODEL_LIST_CASES.find((entry) => entry.name === name);
    const defaults_path = tempFile(
      'defaults.json',
      JSON.stringify(EXECUTION_DEFAULTS)
    );

    const result = await runCheck(id, {
      execFile: fakeModelList({ models: row?.models }),
      defaults_path
    });

    expect(result).toEqual({
      code: 1,
      stdout: `codex debug models does not resolve sol (codex_models_ambiguous:${subject})\n`
    });
  });

  test.each([
    ['installed', 'codex debug models', undefined],
    ['candidate', 'codex debug models --bundled', CANDIDATE_ENV]
  ])(
    'reports %s JSON without a models array as drift',
    async (_name, command, env) => {
      const execFile = fakeModelList({ data: ALL_FAMILIES });

      const result = await runCheck('codex-model-list', {
        execFile,
        ...(env ? { env } : {})
      });

      expect(result).toEqual({
        code: 1,
        stdout: `${command} has no models array\n`
      });
    }
  );

  test('reports broken JSON as unavailable', async () => {
    const execFile = async () => ({ stdout: '{"models":[', stderr: '' });

    const result = await runCheck('codex-model-list', { execFile });

    expect(result).toEqual({ code: 2, stdout: '' });
  });
});

describe('codex-review-models', () => {
  test('passes when only families outside the reviewer presets are missing', async () => {
    const defaults_path = tempFile(
      'defaults.json',
      JSON.stringify(EXECUTION_DEFAULTS)
    );
    const execFile = fakeModelList({
      models: [listed('gpt-6.3-astra'), listed('gpt-6.2-sol')]
    });

    const result = await runCheck('codex-review-models', {
      execFile,
      defaults_path
    });

    expect(result).toEqual({ code: 0, stdout: '' });
  });

  test('reports a reviewer family that no longer resolves', async () => {
    const defaults_path = tempFile(
      'defaults.json',
      JSON.stringify(EXECUTION_DEFAULTS)
    );
    const execFile = fakeModelList({ models: [listed('gpt-6.2-sol')] });

    const result = await runCheck('codex-review-models', {
      execFile,
      defaults_path
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      'codex debug models does not resolve astra (codex_family_unavailable:astra)\n'
    );
  });

  test('reports pinned defaults without a review table as unavailable', async () => {
    const defaults_path = tempFile('defaults.json', '{}');

    const result = await runCheck('codex-review-models', {
      execFile: fakeModelList({ models: [] }),
      defaults_path
    });

    expect(result).toEqual({ code: 2, stdout: '' });
  });
});

describe('declared surfaces match the Worker argv', () => {
  test.each([
    ['headless fresh', { session_id: 's', model: 'opus', effort: 'high' }],
    ['headless resume', { resume_session_id: 's' }],
    ['headless fork', { resume_session_id: 's', fork_session: true }],
    ['headless review', { mode: 'review', model: 'opus-4.8' }],
    ['hub fresh', { hub: true, session_id: 's', model: 'opus' }],
    ['hub fork', { hub: true, resume_session_id: 's', fork_session: true }]
  ])('covers every claude flag of a %s launch', (_name, settings) => {
    const { args } = claudeSpec().buildArgv(BEAD, '/repo', settings);

    expect(CLI_SURFACES.claude.claude.flags).toEqual(
      expect.arrayContaining(flagTokens(args))
    );
  });

  test.each([
    ['codex exec', { model: 'astra', effort: 'high' }],
    ['codex exec', { mode: 'review' }],
    ['codex exec resume', { resume_session_id: 't', model: 'astra' }],
    ['codex exec fork', { resume_session_id: 't', fork_session: true }],
    ['codex', { hub: true, model: 'astra', effort: 'high' }],
    ['codex', { hub: true, mode: 'review' }],
    ['codex resume', { hub: true, resume_session_id: 't', model: 'astra' }],
    ['codex resume', { hub: true, resume_session_id: 't', mode: 'review' }],
    ['codex fork', { hub: true, resume_session_id: 't', fork_session: true }],
    [
      'codex fork',
      { hub: true, resume_session_id: 't', fork_session: true, mode: 'review' }
    ]
  ])('covers every flag of a %s launch with %o', (surface, settings) => {
    const { args } = codexSpec().buildArgv(BEAD, '/repo', settings);

    expect(codexSurface(args)).toBe(surface);
    expect(CLI_SURFACES.codex[surface].flags).toEqual(
      expect.arrayContaining(flagTokens(args))
    );
  });

  test.each([
    ['codex exec resume', false],
    ['codex exec fork', true]
  ])(
    'leaves out the --sandbox a review launch passes to %s, which the CLI refuses',
    (surface, fork_session) => {
      const { args } = codexSpec().buildArgv(BEAD, '/repo', {
        mode: 'review',
        resume_session_id: 't',
        fork_session
      });

      const undeclared = flagTokens(args).filter(
        (flag) => !CLI_SURFACES.codex[surface].flags.includes(flag)
      );
      expect(codexSurface(args)).toBe(surface);
      expect(undeclared).toEqual(['--sandbox']);
    }
  );

  test.each([
    ['headless', { model: 'gemini-4-neon-high' }],
    ['headless resume', { resume_session_id: 'c' }],
    ['hub', { hub: true }],
    ['conflict', { hub: true, launch_kind: 'conflict', effort: 'high' }]
  ])('covers every agy flag of a %s launch', (_name, settings) => {
    const { args } = agySpec().buildArgv(BEAD, '/repo', settings);

    expect(CLI_SURFACES.agy.agy.flags).toEqual(
      expect.arrayContaining(flagTokens(args))
    );
  });

  test('covers every agy conversation flag', () => {
    const args = agyConversationArgs({
      model: 'gemini-4-neon-high',
      conversation_id: 'c',
      prompt: 'task'
    });

    expect(CLI_SURFACES.agy.agy.flags).toEqual(
      expect.arrayContaining(flagTokens(args))
    );
  });

  test.each([
    ['claude', 'claude', {}],
    ['claude', 'claude', { resume_session_id: 's' }],
    ['claude', 'claude', { permission_hook_path: '/hooks/pre-tool-use' }],
    ['codex', 'codex', { speed: 'fast' }],
    ['codex', 'codex resume', { resume_session_id: 't' }]
  ])(
    'covers every %s session-lane flag on %s with %o',
    (runner, surface, input) => {
      const args = sessionLaneCommandArgs({
        runner: /** @type {'claude'|'codex'} */ (runner),
        model: 'model',
        effort: 'high',
        session_id: 's',
        system_prompt: 'contract',
        task_prompt: 'task',
        ...input
      });

      expect(CLI_SURFACES[runner][surface].flags).toEqual(
        expect.arrayContaining(flagTokens(args))
      );
    }
  );
});

describe('declared models match the Worker catalog', () => {
  test('pins the version-numbered claude ids of the builtin catalog', () => {
    const ids = Object.values(builtinCatalog().claude.models)
      .map((model) => model.id)
      .filter((id) => /\d/.test(id));

    expect([...CLAUDE_PINNED_MODELS].sort()).toEqual(ids.sort());
  });

  test('checks the codex families the Worker resolves', () => {
    expect(CODEX_FAMILIES).toEqual([...CATALOG_CODEX_FAMILIES]);
    expect(CODEX_FAMILIES).toEqual(pinnedCodexFamilies());
  });
});

describe('claude-git-watch', () => {
  test('passes when the executable starts the known git watcher', async () => {
    const file = tempFile(
      'claude',
      Buffer.concat([MACH_O_MAGIC, Buffer.from(`\0${CLAUDE_GIT_WATCH}\0`)]),
      0o755
    );

    const result = await runCheck('claude-git-watch', {
      env: { PATH: '', TOOL_CANDIDATE_BIN: file }
    });

    expect(result).toEqual({ code: 0, stdout: '' });
  });

  test('reports an executable whose git watcher changed', async () => {
    const file = tempFile(
      'claude',
      Buffer.concat([MACH_O_MAGIC, Buffer.from('exec 3<&0; "$@"')]),
      0o755
    );

    const result = await runCheck('claude-git-watch', {
      env: { PATH: '', TOOL_CANDIDATE_BIN: file }
    });

    expect(result).toEqual({
      code: 1,
      stdout:
        'the claude executable starts its git file watcher differently or not at all\n'
    });
  });

  test('looks for the script the Worker accepts as a standing service', () => {
    const accepted = fs.readFileSync(
      path.join(REPO_ROOT, 'server', 'worker', 'macos-resources.py'),
      'utf8'
    );

    expect(accepted).toContain(`'${CLAUDE_GIT_WATCH}'`);
  });
});

describe('repo-ops/tool-dependents.toml', () => {
  const { dependents } =
    /** @type {{ dependents: Record<string, { paths: string[], probe?: string, post_probe?: string }> }} */ (
      /** @type {unknown} */ (
        parse(
          fs.readFileSync(
            path.join(REPO_ROOT, 'repo-ops', 'tool-dependents.toml'),
            'utf8'
          )
        )
      )
    );

  test('runs only known checks and leaves none undeclared', () => {
    const commands = Object.values(dependents)
      .flatMap((row) => [row.probe, row.post_probe])
      .filter((command) => command !== undefined);

    expect([...new Set(commands)].sort()).toEqual(
      CHECK_IDS.map(
        (id) => `node server/worker/tool-dependents-check.js ${id}`
      ).sort()
    );
  });

  test('names only files that exist', () => {
    const missing = Object.values(dependents)
      .flatMap((row) => row.paths)
      .filter((file) => !fs.existsSync(path.join(REPO_ROOT, file)));

    expect(missing).toEqual([]);
  });
});
