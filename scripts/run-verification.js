/**
 * Keep the repository's argv and exit semantics on both sides of the host
 * lease. The CLI overrides Vitest config, so cap explicit --maxWorkers here.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import path from 'node:path';

const [, script, kind, ...command] = process.argv;
const env = process.env;
delete env.VERIFICATION_SEATS;
const host = path.join(homedir(), 'bin', 'verification-resources');
const cores = availableParallelism();

/**
 * @param {string[]} argv
 * @param {number} [grant]
 */
function workers(argv, grant) {
  const end = argv.indexOf('--');
  const options = argv.slice(1, end < 0 ? undefined : end);
  const watch =
    options.some((arg) => ['--watch', '--watch=true', '-w'].includes(arg)) ||
    (argv[1] !== 'run' &&
      !options.some((arg) =>
        ['--run', '--run=true', '--watch=false', '--no-watch'].includes(arg)
      ));
  const defaults = watch
    ? Math.max(1, Math.floor(cores / 2))
    : Math.max(1, cores - 1);
  const configured = Number.parseInt(env.VITEST_MAX_WORKERS || '', 10);
  let serial = false;
  /** @type {{index:number, prefix:string, limit:number}|undefined} */
  let specified;
  for (let i = 1; i < argv.length && argv[i] !== '--'; i++) {
    if (
      [
        '--no-file-parallelism',
        '--no-fileParallelism',
        '--fileParallelism=false',
        '--file-parallelism=false'
      ].includes(argv[i])
    ) {
      serial = true;
    }
    const match = /^(--maxWorkers|--max-workers)(?:=(.*))?$/.exec(argv[i]);
    if (!match) {
      continue;
    }
    const value = match[2] ?? argv[++i];
    if (!/^[1-9]\d*%?$/.test(value)) {
      continue;
    }
    const limit = value.endsWith('%')
      ? Math.min(
          cores,
          Math.max(1, Math.round((parseInt(value, 10) * cores) / 100))
        )
      : Number(value);
    specified = {
      index: i,
      prefix: match[2] === undefined ? '' : match[1] + '=',
      limit
    };
  }
  const requested = serial
    ? 1
    : configured > 0
      ? Math.min(configured, specified?.limit ?? Infinity)
      : (specified?.limit ?? defaults);
  if (
    !grant ||
    (env.VERIFICATION_MODE === 'observe' &&
      grant >= requested &&
      (!Number.isFinite(configured) || configured <= requested))
  ) {
    return requested;
  }
  const effective = Math.min(grant, requested, specified?.limit ?? Infinity);
  // Vitest reads VITEST_MAX_WORKERS after config and command-line options.
  if (configured > effective) {
    env.VITEST_MAX_WORKERS = String(effective);
  }
  if (specified) {
    if (specified.limit > effective) {
      argv[specified.index] = specified.prefix + effective;
    }
  } else {
    argv.splice(end < 0 ? argv.length : end, 0, `--maxWorkers=${effective}`);
  }
  return requested;
}

/** @param {string[]} args */
function run(args) {
  const child = spawn(args[0], args.slice(1), { stdio: 'inherit' });
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
    process.once(signal, () => {
      child.kill(signal);
    });
  }
  child.once('error', (error) => {
    console.error(error.message);
    process.exitCode = 127;
  });
  child.once('exit', finish);
  return child;
}

/**
 * @param {number|null} code
 * @param {NodeJS.Signals|null} signal
 */
function finish(code, signal) {
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } else {
    process.exitCode = code ?? 1;
  }
}

/**
 * Judge the failed files of a full run alone. A filtered run and a watch keep
 * their own result.
 *
 * @param {string[]} args
 * @param {number} [requested]
 */
async function runTest(args, requested = 1) {
  const judge = await import('../server/worker/verification-rerun.js').catch(
    () => {
      console.error(
        'verification-resources: failed files keep the result of this run'
      );
      return null;
    }
  );
  if (judge) {
    const whole = judge.wholeSuite(args);
    const seats =
      requested > 1 ? await judge.createSeats(args, requested) : null;
    if (whole || seats) {
      const { code, signal } = await judge.runSuite(
        args,
        whole,
        seats,
        requested
      );
      finish(code, signal);
      return;
    }
  }
  // Only a run judged here may name warning items or a final failure. A test
  // that starts another check must not write into them.
  delete env.VERIFICATION_WARNING_FILE;
  delete env.VERIFICATION_VERDICT_FILE;
  run(args);
}

async function launch() {
  if (kind === 'capabilities' && command[0] === '--json') {
    console.log(
      JSON.stringify({
        queue_version: 1,
        features: [
          'run',
          'result',
          'turn',
          'pre-handoff',
          'priority-v1',
          'worker-progress-v1',
          'session-progress-v1',
          'warning-items-v1',
          'attempt-refund-v1',
          'turn-result-v1',
          'issue-seats-v1',
          'repo-operation-v1'
        ]
      })
    );
    return;
  }
  if (kind === 'managed-child') {
    const { executeLeased } =
      await import('../server/worker/verification-command.js');
    process.exitCode = await executeLeased(
      env.VERIFICATION_EXECUTION || '',
      command,
      workers
    );
    return;
  }
  if (kind === 'leased-install') {
    // The host starts a separate process group. Recheck the original
    // deadline after waiting and cover that group even if runShell has
    // already reaped the outer launcher.
    const left = Number(env.VERIFICATION_DEADLINE_MS) - Date.now();
    if (!(left > 0)) {
      console.error(
        'verification-resources: install deadline expired while waiting'
      );
      process.exitCode = 124;
      return;
    }
    const child = run(command);
    const timer = setTimeout(() => {
      if (process.platform !== 'win32') {
        try {
          process.kill(-process.pid, 'SIGKILL');
          return;
        } catch {
          // Unsupported hosts keep the original outer process group.
        }
      }
      child.kill('SIGKILL');
    }, left);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    return;
  }
  if (kind === 'leased-test') {
    const grant = Number(env.VERIFICATION_GRANTED);
    const requested =
      Number.isSafeInteger(grant) && grant > 0 ? workers(command, grant) : 1;
    await runTest(command, requested);
    return;
  }
  // The pinned repo-ops installer can also evaluate this script as source.
  // Keep the legacy path standalone, including on older base revisions.
  if (
    env.VERIFICATION_PR_CONTEXT &&
    env.VERIFICATION_PR_ADAPTER &&
    script !== env.VERIFICATION_PR_ADAPTER
  ) {
    run([process.execPath, env.VERIFICATION_PR_ADAPTER, kind, ...command]);
    return;
  }
  if (
    env.VERIFICATION_QUEUE_FILE !== undefined ||
    env.VERIFICATION_PR_CONTEXT !== undefined
  ) {
    const { managedCommand } =
      await import('../server/worker/verification-command.js');
    const requested = kind === 'test' ? workers(command) : 1;
    const exit = await managedCommand({
      script,
      kind,
      command,
      requested,
      file: env.VERIFICATION_QUEUE_FILE || ''
    });
    if (exit !== null) {
      process.exitCode = exit;
      return;
    }
  }
  if (kind !== 'test') {
    // Only a test run is judged alone, so no nested check may report a final
    // failure for this one.
    delete env.VERIFICATION_VERDICT_FILE;
  }
  // This script also runs on its own. Without the module the common runner
  // still derives the scope from the command.
  const rerun =
    kind === 'test'
      ? await import('../server/worker/verification-rerun.js').catch(() => null)
      : null;
  const scope =
    kind === 'test' ? rerun?.effectiveScope(kind, command) : 'short';
  const operation =
    scope === 'full' &&
    !env.VERIFICATION_PR_CONTEXT &&
    env.REPO_OPS_TARGET_SHA &&
    env.REPO_OPS_TARGET_BASE &&
    env.VERIFICATION_REQUEST_ID &&
    env.VERIFICATION_RUN_ID &&
    env.VERIFICATION_ATTEMPT_ID &&
    env.VERIFICATION_REPO_ROOT;
  try {
    accessSync(host, constants.X_OK);
  } catch (error) {
    if (operation) {
      if (
        !['ENOENT', 'EACCES'].includes(
          String(/** @type {NodeJS.ErrnoException} */ (error).code)
        )
      ) {
        throw error;
      }
      const { fallbackCommand } =
        await import('../server/worker/verification-operations.js');
      const fallback = fallbackCommand(env, [
        process.execPath,
        script,
        'leased-test',
        ...command
      ]);
      if (fallback) {
        console.error(
          'verification-resources: unavailable, checking serial ownership'
        );
        run(fallback);
        return;
      }
    }
    console.error(
      'verification-resources: not installed, keeping original command'
    );
    if (kind === 'test') {
      await runTest(command);
    } else {
      run(command);
    }
    return;
  }
  const id = env.VERIFICATION_RUN_ID || randomUUID();
  const suffix = operation ? '' : '/' + kind;
  const args = [
    host,
    'run',
    '--workspace',
    'beads-ui',
    '--kind',
    kind,
    ...(scope ? ['--scope', scope] : []),
    '--run-id',
    id + suffix,
    '--request-id',
    (env.VERIFICATION_REQUEST_ID || id) + suffix,
    '--requested',
    String(kind === 'test' ? workers(command) : 1)
  ];
  if (operation) {
    args.push('--repo-root', operation);
  }
  if (env.VERIFICATION_ATTEMPT_ID && (env.VERIFICATION_BEAD_ID || operation)) {
    if (env.VERIFICATION_BEAD_ID) {
      args.push('--bead-id', env.VERIFICATION_BEAD_ID);
    }
    args.push('--attempt-id', env.VERIFICATION_ATTEMPT_ID);
  }
  // Only an explicit deadline limits the wait for a seat. A silence limit
  // starts with the command, so VERIFICATION_IDLE_MS does not count here.
  const remaining = env.VERIFICATION_DEADLINE_MS
    ? Number(env.VERIFICATION_DEADLINE_MS) - Date.now()
    : NaN;
  if (Number.isFinite(remaining)) {
    if (remaining <= 0) {
      console.error(
        'verification-resources: verification deadline expired before allocation'
      );
      process.exitCode = 124;
      return;
    }
    args.push('--wait-seconds', String(remaining / 1000));
  }
  args.push('--');
  if (kind === 'test') {
    args.push(process.execPath, script, 'leased-test');
  } else if (
    kind === 'install' &&
    env.VERIFICATION_DEADLINE_MS &&
    path.isAbsolute(script)
  ) {
    args.push(process.execPath, script, 'leased-install');
  }
  run([...args, ...command]);
}

launch().catch(() => {
  console.error(
    'verification-resources: request or original result unconfirmed'
  );
  process.exitCode = 125;
});
