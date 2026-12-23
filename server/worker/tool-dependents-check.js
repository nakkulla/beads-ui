/**
 * Read-only checks behind `repo-ops/tool-dependents.toml`: does an agent CLI
 * still accept what beads-ui passes to it? New models and flags are not drift.
 *
 * Exit codes follow the `tool-dependents` contract: 0 matches, 1 drift with the
 * reason on the first stdout line, 2 cannot be checked here. Node itself exits
 * 1 on a crash, so every failure is turned into 2 explicitly.
 *
 * Only Node builtins are imported statically: a repo module that fails to load
 * would exit 1 and look like CLI drift, so the Worker's codex resolver is loaded
 * inside its check. The test compares the tables below with the real launch
 * builders.
 */
import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/**
 * @typedef {'claude'|'codex'|'agy'} CliTool
 * @typedef {{ flags: string[], commands?: string[] }} CliSurface
 * @typedef {(file: string, args: string[], options: { env: NodeJS.ProcessEnv, timeout: number, maxBuffer: number }) => Promise<{ stdout: string, stderr: string }>} ExecFile
 * @typedef {{ env: NodeJS.ProcessEnv, execFile: ExecFile, defaults_path: string, write: (text: string) => void, warn: (text: string) => void }} CheckDeps
 */

const COMMAND_TIMEOUT_MS = 20_000;
// A codex model list alone is about 1 MB, the execFile default limit.
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const READ_BLOCK_BYTES = 4 * 1024 * 1024;
const EXECUTABLE_MAGICS = ['cffaedfe', 'cafebabe', '7f454c46'];

/**
 * What beads-ui passes on each command, keyed by the command words.
 *
 * `codex exec resume` and `codex exec fork` have no `--sandbox`: the CLI
 * refuses it there although the review launch builder adds it.
 *
 * @type {Record<string, Record<string, CliSurface>>}
 */
export const CLI_SURFACES = {
  claude: {
    claude: {
      flags: [
        '-p',
        '--output-format',
        '--verbose',
        '--session-id',
        '--resume',
        '--fork-session',
        '--model',
        '--effort',
        '--permission-mode',
        '--allow-dangerously-skip-permissions',
        '--settings',
        '--strict-mcp-config',
        '--disallowedTools',
        '--append-system-prompt',
        '--no-chrome'
      ]
    }
  },
  codex: {
    codex: {
      flags: [
        '-m',
        '--model',
        '-c',
        '--sandbox',
        '--dangerously-bypass-approvals-and-sandbox'
      ],
      commands: ['exec', 'resume', 'fork', 'debug']
    },
    'codex exec': {
      flags: [
        '--json',
        '-m',
        '-c',
        '--sandbox',
        '--skip-git-repo-check',
        '--dangerously-bypass-approvals-and-sandbox'
      ],
      commands: ['resume', 'fork']
    },
    'codex exec resume': {
      flags: [
        '--json',
        '-m',
        '-c',
        '--dangerously-bypass-approvals-and-sandbox'
      ]
    },
    'codex exec fork': {
      flags: [
        '--json',
        '-m',
        '-c',
        '--dangerously-bypass-approvals-and-sandbox'
      ]
    },
    'codex resume': {
      flags: [
        '-m',
        '--model',
        '-c',
        '--sandbox',
        '--dangerously-bypass-approvals-and-sandbox'
      ]
    },
    'codex fork': {
      flags: [
        '-m',
        '-c',
        '--sandbox',
        '--dangerously-bypass-approvals-and-sandbox',
        '-C'
      ]
    },
    'codex debug': { flags: [], commands: ['models'] }
  },
  agy: {
    agy: {
      flags: [
        '-p',
        '-i',
        '--output-format',
        '--model',
        '--effort',
        '--dangerously-skip-permissions',
        '--conversation'
      ],
      commands: ['models']
    }
  }
};

/** Claude choices that name a version; the others are family aliases. */
export const CLAUDE_PINNED_MODELS = ['claude-opus-4-8', 'claude-opus-4-6'];

/**
 * The shell script Claude Code keeps its Git file watcher under. The same text
 * in `macos-resources.py` tells the watcher from work that is still running.
 */
export const CLAUDE_GIT_WATCH =
  'exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper';

export const CODEX_FAMILIES = ['astra', 'sol', 'terra', 'luna'];

/**
 * Options and subcommands a help page defines. Descriptions also mention other
 * flags, so only the start of an option line counts; descriptions are indented
 * by 10 columns or more.
 *
 * @param {string} help
 * @returns {{ flags: Set<string>, commands: Set<string> }}
 */
export function parseHelp(help) {
  /** @type {Set<string>} */
  const flags = new Set();
  /** @type {Set<string>} */
  const commands = new Set();
  let in_commands = false;
  for (const line of help.split('\n')) {
    if (/^\S/.test(line)) {
      in_commands = /^(?:Commands|Available subcommands):/.test(line);
    }
    const option =
      /^ {2,6}(-{1,2}[A-Za-z][\w-]*(?:, +-{1,2}[A-Za-z][\w-]*)*)/.exec(line);
    if (option) {
      for (const flag of option[1].split(/, +/)) {
        flags.add(flag);
      }
      continue;
    }
    const command = in_commands ? /^ {2}([a-z][\w-]*)/.exec(line) : null;
    if (command) {
      commands.add(command[1]);
    }
  }
  return { flags, commands };
}

/**
 * @param {CliTool} tool
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function toolBinary(tool, env) {
  if (env.TOOL_CANDIDATE_BIN) {
    return env.TOOL_CANDIDATE_BIN;
  }
  if (tool !== 'agy') {
    return tool;
  }
  if (!env.HOME) {
    throw new Error('HOME is not set');
  }
  return path.join(env.HOME, '.local', 'bin', 'agy');
}

/**
 * @param {CliTool} tool
 * @param {string[]} args
 * @param {CheckDeps} deps
 */
function runTool(tool, args, deps) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...deps.env, AGY_SILENT: '1', CODEX_SILENT: '1' };
  if (env.TOOL_CANDIDATE_HOME && tool === 'claude') {
    env.CLAUDE_CONFIG_DIR = env.TOOL_CANDIDATE_HOME;
  }
  if (env.TOOL_CANDIDATE_HOME && tool === 'codex') {
    env.CODEX_HOME = env.TOOL_CANDIDATE_HOME;
  }
  return deps.execFile(toolBinary(tool, deps.env), args, {
    env,
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES
  });
}

/**
 * @param {CliTool} tool
 * @param {string} name
 * @param {CliSurface} surface
 * @param {CheckDeps} deps
 * @returns {Promise<string|null>} The drift reason, or null when all is listed.
 */
async function surfaceDrift(tool, name, surface, deps) {
  const args = [...name.split(' ').slice(1), '--help'];
  const { stdout, stderr } = await runTool(tool, args, deps);
  // agy prints its help on stderr.
  const listed = parseHelp(`${stdout}\n${stderr}`);
  const wanted_commands = surface.commands ?? [];
  if (
    listed.flags.size === 0 ||
    (wanted_commands.length > 0 && listed.commands.size === 0)
  ) {
    throw new Error(`${name} --help is not readable`);
  }
  const missing = [
    ...surface.flags.filter((flag) => !listed.flags.has(flag)),
    ...wanted_commands.filter((command) => !listed.commands.has(command))
  ];
  return missing.length > 0
    ? `${name} --help does not list ${missing.join(', ')}`
    : null;
}

/**
 * @param {CliTool} tool
 * @param {CheckDeps} deps
 * @returns {Promise<string|null>}
 */
async function flagDrift(tool, deps) {
  const results = await Promise.allSettled(
    Object.entries(CLI_SURFACES[tool]).map(([name, surface]) =>
      surfaceDrift(tool, name, surface, deps)
    )
  );
  /** @type {string[]} */
  const reasons = [];
  /** @type {unknown[]} */
  const failures = [];
  for (const result of results) {
    if (result.status === 'rejected') {
      failures.push(result.reason);
    } else if (result.value !== null) {
      reasons.push(result.value);
    }
  }
  // Drift seen on one command stands even if another command was unreadable.
  if (reasons.length > 0) {
    return reasons.join('; ');
  }
  if (failures.length > 0) {
    throw failures[0];
  }
  return null;
}

/**
 * The file a shell would run: the first executable regular file.
 *
 * @param {string} binary
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveExecutable(binary, env) {
  const candidates = binary.includes('/')
    ? [binary]
    : (env.PATH ?? '')
        .split(path.delimiter)
        .filter((dir) => dir !== '')
        .map((dir) => path.join(dir, binary));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return fs.realpathSync(candidate);
      }
    } catch {
      continue;
    }
  }
  throw new Error(`${binary} not found`);
}

/**
 * Search a native executable block by block; claude is over 300 MB.
 *
 * @param {string} file
 * @param {string[]} needles
 * @returns {string[]} The needles the file does not contain.
 */
function missingStrings(file, needles) {
  const missing = new Set(needles);
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  const buffer = Buffer.alloc(overlap + READ_BLOCK_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    let carried = 0;
    let first = true;
    while (missing.size > 0) {
      const read = fs.readSync(fd, buffer, carried, READ_BLOCK_BYTES, null);
      if (first) {
        // A script wrapper holds no model ids, so absence would prove nothing.
        if (!EXECUTABLE_MAGICS.includes(buffer.toString('hex', 0, 4))) {
          throw new Error(`${file} is not a native executable`);
        }
        first = false;
      }
      if (read === 0) {
        break;
      }
      const filled = buffer.subarray(0, carried + read);
      for (const needle of missing) {
        if (filled.includes(needle)) {
          missing.delete(needle);
        }
      }
      carried = Math.min(overlap, filled.length);
      buffer.copy(buffer, 0, filled.length - carried, filled.length);
    }
  } finally {
    fs.closeSync(fd);
  }
  return [...missing];
}

/**
 * @param {CheckDeps} deps
 * @returns {Promise<string|null>}
 */
async function claudePinnedModelDrift(deps) {
  const file = resolveExecutable(toolBinary('claude', deps.env), deps.env);
  const missing = missingStrings(file, CLAUDE_PINNED_MODELS);
  return missing.length > 0
    ? `the claude executable does not contain ${missing.join(', ')}`
    : null;
}

/**
 * @param {CheckDeps} deps
 * @returns {Promise<string|null>}
 */
async function claudeGitWatchDrift(deps) {
  const file = resolveExecutable(toolBinary('claude', deps.env), deps.env);
  return missingStrings(file, [CLAUDE_GIT_WATCH]).length > 0
    ? 'the claude executable starts its git file watcher differently or not at all'
    : null;
}

/**
 * @param {string[]} families
 * @param {CheckDeps} deps
 * @returns {Promise<string|null>}
 */
async function codexFamilyDrift(families, deps) {
  // The Worker resolves families from the account list. A candidate runs logged
  // out and has only its bundled list, which can differ from that list, so a
  // family missing there is unknown rather than drift.
  const is_candidate = Boolean(deps.env.TOOL_CANDIDATE_HOME);
  const args = ['debug', 'models', ...(is_candidate ? ['--bundled'] : [])];
  const command = `codex ${args.join(' ')}`;
  const { stdout } = await runTool('codex', args, deps);
  const models = JSON.parse(stdout)?.models;
  // Readable JSON in another shape is drift: the Worker reads `models` too.
  if (!Array.isArray(models)) {
    return `${command} has no models array`;
  }
  const { codexNameTable } = await import('./codex-model-list.js');
  const { errors } = codexNameTable(models, families);
  const unresolved = families
    .filter((family) => Object.hasOwn(errors, family))
    .map((family) => `${family} (${errors[family]})`);
  if (unresolved.length === 0) {
    return null;
  }
  const reason = `${command} does not resolve ${unresolved.join(', ')}`;
  if (is_candidate) {
    throw new Error(`${reason}; the account list is checked after install`);
  }
  return reason;
}

/**
 * Codex families the reviewer presets point to. The other reviewers run on
 * claude or agy, whose aliases cannot be listed without an account.
 *
 * @param {string} defaults_path
 * @returns {string[]}
 */
function reviewerFamilies(defaults_path) {
  const defaults = JSON.parse(fs.readFileSync(defaults_path, 'utf8'));
  const known = defaults.implementation.model_catalog.codex.families;
  const reviewers = /** @type {Array<{ model: string }>} */ (
    Object.values(defaults.review.reviewers)
  );
  const families = reviewers
    .map((reviewer) => reviewer.model)
    .filter((model) => known.includes(model));
  if (families.length === 0) {
    throw new Error('no reviewer preset names a codex family');
  }
  return [...new Set(families)];
}

/** @type {Record<string, (deps: CheckDeps) => Promise<string|null>>} */
const CHECKS = {
  'claude-flags': (deps) => flagDrift('claude', deps),
  'codex-flags': (deps) => flagDrift('codex', deps),
  'agy-flags': (deps) => flagDrift('agy', deps),
  'claude-pinned-models': claudePinnedModelDrift,
  'claude-git-watch': claudeGitWatchDrift,
  'codex-model-list': (deps) => codexFamilyDrift(CODEX_FAMILIES, deps),
  'codex-review-models': async (deps) =>
    codexFamilyDrift(reviewerFamilies(deps.defaults_path), deps)
};

export const CHECK_IDS = Object.keys(CHECKS);

/**
 * @param {string[]} args
 * @param {Partial<CheckDeps>} [overrides]
 * @returns {Promise<number>} The exit code.
 */
export async function main(args, overrides = {}) {
  /** @type {CheckDeps} */
  const deps = {
    env: process.env,
    execFile: promisify(child_process.execFile),
    defaults_path: fileURLToPath(
      new URL(
        '../../generated/contracts/execution-defaults.json',
        import.meta.url
      )
    ),
    write: (text) => process.stdout.write(text),
    warn: (text) => process.stderr.write(text),
    ...overrides
  };
  try {
    const [id] = args;
    if (args.length !== 1 || !Object.hasOwn(CHECKS, id)) {
      throw new Error(`usage: <${CHECK_IDS.join('|')}>`);
    }
    const reason = await CHECKS[id](deps);
    if (reason === null) {
      return 0;
    }
    deps.write(`${reason}\n`);
    return 1;
  } catch (error) {
    deps.warn(`cannot check: ${/** @type {Error} */ (error).message}\n`);
    return 2;
  }
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // Also receives unhandled rejections and a closed stdout.
  process.on('uncaughtException', () => process.exit(2));
  process.exitCode = await main(process.argv.slice(2));
}
