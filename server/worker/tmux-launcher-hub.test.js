import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { hubReply, renamedHubFields } from '../../test/session-hub.js';
import {
  readHubRecord,
  reserveHubCommand,
  writeHubRecord
} from './hub-attempt.js';
import {
  EXTERNAL_RESUME_PANE_MARKER,
  INQUIRY_PANE_MARKER,
  RESOLVE_PANE_MARKER,
  createTmuxLauncher
} from './tmux-launcher.js';

const INPUT = {
  marker: RESOLVE_PANE_MARKER,
  key: 'foreign:UI-g4vm',
  tmux_session: 'bdui-inquiry',
  window_name: 'resolve-UI-g4vm',
  cwd: '/tmp/a project',
  commandArgs: ['--resume', 'sid', 'a "quoted" prompt\nwith $literal text']
};
const LOCATION = {
  tmux_session: 'bdui-inquiry',
  window: '@9',
  pane: '%9'
};

/**
 * Replace the CLI boundary, leaving launcher argument construction intact.
 *
 * @param {Record<string, any>} [script]
 * @param {string[]} [flags] - The conversation settings' model/effort flags.
 */
function makeHub(script = {}, flags = []) {
  const runSessionHub = vi.fn(async (/** @type {string[]} */ args) => {
    if (args[0] === 'find') {
      return hubReply(script.find ?? { found: false });
    }
    if (args[0] === 'alive') {
      return hubReply({ alive: script.alive ?? 'alive' });
    }
    if (args[0] === 'focus') {
      return script.focus_code
        ? hubReply({ code: 'focus_failed' }, script.focus_code)
        : hubReply({ focused: true, pane: args[2] });
    }
    return hubReply({ status: 'launched', ...LOCATION, ...script.open });
  });
  const launcher = createTmuxLauncher({
    runSessionHub,
    resolveRunner: () => '/bin/claude',
    launchFlags: () => flags,
    log: () => {}
  });
  return { launcher, runSessionHub };
}

/**
 * The argv after `--` of the hub `open` call.
 *
 * @param {import('vitest').Mock} runSessionHub
 * @returns {string[]}
 */
function openedCommand(runSessionHub) {
  const open = runSessionHub.mock.calls
    .map(([args]) => /** @type {string[]} */ (args))
    .find((args) => args[0] === 'open');
  if (!open) {
    throw new Error('open call missing');
  }
  return open.slice(open.indexOf('--') + 1);
}

const CSWAP_REFUSAL =
  "Error: Account-4 (held@example.com)'s session login is not valid — run `cswap session login 4`.";

const PTY_DRIVER = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time

pid, master = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])

deadline = time.monotonic() + 8
output = b''
ready = False
try:
    while time.monotonic() < deadline:
        if not select.select([master], [], [], 0.1)[0]:
            continue
        try:
            chunk = os.read(master, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        if not ready:
            output += chunk
            if b'TTY_READY' in output:
                ready = True
                size = struct.pack('HHHH', 31, 85, 0, 0)
                fcntl.ioctl(master, termios.TIOCSWINSZ, size)
                os.write(master, b'mock answer\\n')
    else:
        raise TimeoutError('mock pane did not exit')
finally:
    os.close(master)
    done, status = os.waitpid(pid, os.WNOHANG)
    if not done:
        if time.monotonic() >= deadline:
            os.killpg(pid, signal.SIGKILL)
        _, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

/** @param {string} boundary */
async function runStartup(boundary) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h-'));
  const dir = path.join(root, 'attempt');
  const screen = path.join(root, 'screen');
  const stderr_path = path.join(root, 'stderr.log');
  const socket_path = path.join(root, 'herdr.sock');
  const cswap = path.join(root, 'cswap');
  const attempt_id = 'startup';
  const session_id = 'reserved-session';
  const transcript_path = path.join(
    root,
    '.claude',
    'projects',
    'repo',
    `${session_id}.jsonl`
  );
  fs.mkdirSync(path.dirname(transcript_path), { recursive: true });
  const line =
    boundary === 'wrong-account'
      ? CSWAP_REFUSAL.replace('held@example.com', 'other@example.com')
      : boundary === 'wrong-number'
        ? CSWAP_REFUSAL.replace('login 4', 'login 2')
        : CSWAP_REFUSAL;
  const output =
    boundary === 'old-line'
      ? ''
      : boundary === 'duplicate'
        ? `${line}\n${line}\n`
        : boundary === 'input'
          ? `echoed input\n${line}\n`
          : `${line}\n`;
  fs.writeFileSync(path.join(root, 'herdr'), '#!/bin/sh\nexit 0\n', {
    mode: 0o700
  });
  fs.writeFileSync(
    cswap,
    `#!${process.execPath}\n${boundary === 'initialized' ? `require('node:fs').writeFileSync(${JSON.stringify(transcript_path)}, '{"type":"user"}\\n');` : ''}\nif (${JSON.stringify(boundary)} === 'cancelled') { setTimeout(() => process.exit(1), 1000); } else { process.stderr.write(${JSON.stringify(output)}, () => process.exit(${boundary === 'success' ? 0 : 1})); }\n`,
    { mode: 0o700 }
  );
  const observed_stderr =
    boundary === 'write-failure' ? path.join(root, 'foreign.log') : stderr_path;
  fs.writeFileSync(observed_stderr, '', { mode: 0o644 });
  if (boundary === 'write-failure') {
    fs.symlinkSync(observed_stderr, stderr_path);
  }
  fs.writeFileSync(
    screen,
    boundary === 'old-line' ? `${line}\n` : 'earlier screen text\n'
  );
  reserveHubCommand(dir, {
    attempt_id,
    bead_id: 'S1',
    cwd: root,
    runner: ['codex', 'agy'].includes(boundary) ? boundary : 'claude',
    automatic: true,
    command: cswap,
    args: ['run', 'held@example.com', '--share-history', '--'],
    stderr_path,
    settings: {
      cswap_path: cswap,
      claude_account: 'held@example.com',
      session_id,
      ...(boundary === 'resume' ? { resume_session_id: session_id } : {})
    }
  });
  if (boundary === 'resume') {
    fs.writeFileSync(transcript_path, '{"type":"user"}\n');
  }
  let read_count = 0;
  /** @type {boolean[]} */
  const exit_at_read = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk;
      if (!data.endsWith('\n')) {
        return;
      }
      const request = JSON.parse(data);
      read_count++;
      exit_at_read.push(fs.existsSync(path.join(dir, 'exit.json')));
      if (boundary !== 'timeout') {
        const result =
          request.method === 'fork.window.read'
            ? {
                code: 'applied',
                target: { pane_id: request.params.pane_id },
                ...(boundary === 'unknown-input'
                  ? {}
                  : { input_gen: boundary === 'unseen-input' ? 1 : 0 }),
                pending: false
              }
            : {
                read: {
                  pane_id:
                    boundary === 'wrong-pane'
                      ? 'elsewhere'
                      : request.params.pane_id,
                  source: 'recent_unwrapped',
                  format: 'text',
                  text:
                    boundary === 'empty-screen'
                      ? ''
                      : fs.readFileSync(screen, 'utf8')
                }
              };
        socket.end(JSON.stringify({ id: request.id, result }) + '\n');
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket_path, () => resolve(undefined));
  });
  const screen_fd = fs.openSync(screen, 'a');
  const launcher = fileURLToPath(
    new URL('./hub-attempt-start.js', import.meta.url)
  );
  const child = spawn(process.execPath, [launcher, dir, attempt_id], {
    cwd: root,
    env: {
      ...process.env,
      HOME: root,
      HERDR_PANE_ID: 'mock-pane',
      HERDR_SOCKET_PATH: socket_path,
      PATH: root + path.delimiter + process.env.PATH
    },
    stdio: ['ignore', screen_fd, screen_fd]
  });
  fs.closeSync(screen_fd);
  const closed = once(child, 'close');
  try {
    if (boundary === 'cancelled') {
      await vi.waitFor(() =>
        expect(fs.existsSync(path.join(dir, 'runner.json'))).toBe(true)
      );
      writeHubRecord(dir, 'stop.json', { attempt_id });
    }
    const exit = await vi.waitFor(
      () => {
        const record = readHubRecord(dir, 'exit.json', attempt_id);
        expect(record).toBeTruthy();
        return record;
      },
      { timeout: 5000 }
    );

    return {
      exit,
      read_count,
      exit_at_read,
      stderr: fs.readFileSync(observed_stderr, 'utf8'),
      mode: fs.statSync(observed_stderr).mode & 0o777
    };
  } finally {
    writeHubRecord(dir, 'release.json', { attempt_id });
    await closed;
    await new Promise((resolve) => server.close(resolve));
    await removeTempDir(root);
  }
}

test('binds automatic Codex without the Worker only after its marker becomes unique', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-codex-'));
  const dir = path.join(root, 'attempt');
  const attempt_id = 'codex-owner';
  const row = {
    mux: 'herdr',
    pane_id: 'mine',
    workspace: 'hub',
    session_id: 'own-session',
    markers: {
      '@bdui_worker_attempt': attempt_id,
      '@bdui_session_lane_bead': 'S1'
    }
  };
  const windows = path.join(root, 'windows');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'herdr'), '#!/bin/sh\nexit 0\n', {
    mode: 0o700
  });
  fs.writeFileSync(
    path.join(root, 'bin', 'session-hub'),
    '#!/bin/sh\ncat windows\ntouch queried\n',
    { mode: 0o700 }
  );
  fs.writeFileSync(
    windows,
    hubReply({ windows: [row, { ...row, pane_id: 'duplicate' }] }).stdout
  );
  reserveHubCommand(dir, {
    attempt_id,
    bead_id: 'S1',
    cwd: root,
    runner: 'codex',
    automatic: true,
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 12000)'],
    settings: {}
  });
  const launcher = fileURLToPath(
    new URL('./hub-attempt-start.js', import.meta.url)
  );
  const child = spawn(process.execPath, [launcher, dir, attempt_id], {
    cwd: root,
    env: {
      ...process.env,
      HOME: root,
      HERDR_PANE_ID: 'mine',
      PATH: root + path.delimiter + process.env.PATH
    },
    stdio: 'ignore'
  });
  const closed = once(child, 'close');
  try {
    await vi.waitFor(
      () => expect(fs.existsSync(path.join(root, 'queried'))).toBe(true),
      { timeout: 3500 }
    );
    expect(readHubRecord(dir, 'conversation.json', attempt_id)).toBeNull();

    fs.writeFileSync(windows, hubReply({ windows: [row] }).stdout);

    await vi.waitFor(
      () =>
        expect(
          readHubRecord(dir, 'conversation.json', attempt_id)
        ).toMatchObject({
          session_id: row.session_id,
          pane_id: row.pane_id,
          attempt_id
        }),
      { timeout: 4500 }
    );
  } finally {
    writeHubRecord(dir, 'stop.json', { attempt_id });
    writeHubRecord(dir, 'release.json', { attempt_id });
    await closed;
    await removeTempDir(root);
  }
}, 16000);

describe('interactive Claude startup', () => {
  test('preserves inherited terminal input, resize and foreground stop', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h-pty-'));
    const dir = path.join(root, 'attempt');
    const observation_path = path.join(root, 'observed.json');
    const stopped_path = path.join(root, 'stopped');
    const cswap = path.join(root, 'cswap');
    const attempt_id = 'tty-startup';
    const launcher = fileURLToPath(
      new URL('./hub-attempt-start.js', import.meta.url)
    );
    fs.writeFileSync(path.join(root, 'herdr'), '#!/bin/sh\nexit 0\n', {
      mode: 0o700
    });
    fs.writeFileSync(
      cswap,
      `#!${process.execPath}
const fs = require('node:fs');
let input;
function observe() {
  if (input && process.stdout.columns && process.stdout.rows) {
    fs.writeFileSync(${JSON.stringify(observation_path)}, JSON.stringify({
      tty: [process.stdin.isTTY, process.stdout.isTTY, process.stderr.isTTY],
      columns: process.stdout.columns,
      rows: process.stdout.rows,
      input
    }));
  }
}
process.stdout.on('resize', observe);
process.stdin.once('data', (chunk) => { input = String(chunk); observe(); });
process.stdin.resume();
process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(stopped_path)}, 'SIGTERM'); process.exit(143); });
console.log('TTY_READY');
`,
      { mode: 0o700 }
    );
    reserveHubCommand(dir, {
      attempt_id,
      bead_id: 'S1',
      cwd: root,
      runner: 'claude',
      automatic: true,
      command: cswap,
      args: ['run', 'held@example.com', '--share-history', '--'],
      stderr_path: path.join(root, 'stderr.log'),
      settings: {
        cswap_path: cswap,
        claude_account: 'held@example.com',
        session_id: 'reserved-session'
      }
    });
    const pane = spawn(
      'python3',
      ['-c', PTY_DRIVER, process.execPath, launcher, dir, attempt_id],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          HERDR_PANE_ID: 'mock-pane',
          PATH: root + path.delimiter + process.env.PATH
        },
        stdio: 'ignore'
      }
    );
    const closed = once(pane, 'close');
    try {
      const observation = await vi.waitFor(
        () => {
          const value = JSON.parse(fs.readFileSync(observation_path, 'utf8'));
          expect(value).toMatchObject({ columns: 85, rows: 31 });
          return value;
        },
        { timeout: 30000 }
      );
      writeHubRecord(dir, 'stop.json', { attempt_id });
      const exit = await vi.waitFor(
        () => {
          const record = readHubRecord(dir, 'exit.json', attempt_id);
          expect(record).toMatchObject({ attempt_id, code: 143 });
          return record;
        },
        { timeout: 30000 }
      );

      expect(observation).toEqual({
        tty: [true, true, true],
        columns: 85,
        rows: 31,
        input: 'mock answer\n'
      });
      expect(fs.readFileSync(stopped_path, 'utf8')).toBe('SIGTERM');
      expect(exit).not.toHaveProperty('startup_diagnostic');
    } finally {
      writeHubRecord(dir, 'stop.json', { attempt_id });
      writeHubRecord(dir, 'release.json', { attempt_id });
      await closed;
      await removeTempDir(root);
    }
  }, 60000);

  test('publishes one private account refusal before the attempt exit', async () => {
    const result = await runStartup('refusal');

    expect(result).toMatchObject({
      exit: {
        code: 1,
        startup_diagnostic: {
          account: 'held@example.com',
          session_id: 'reserved-session',
          start: 'new'
        }
      },
      read_count: 2,
      exit_at_read: [false, false],
      stderr: CSWAP_REFUSAL + '\n',
      mode: 0o600
    });
  });

  test('separates a resume startup from the previous conversation on disk', async () => {
    const result = await runStartup('resume');

    expect(result.exit.startup_diagnostic).toMatchObject({ start: 'resume' });
    expect(result.stderr).toBe(CSWAP_REFUSAL + '\n');
  });

  test.each([
    'wrong-pane',
    'wrong-account',
    'wrong-number',
    'old-line',
    'duplicate',
    'input',
    'unseen-input',
    'unknown-input',
    'empty-screen',
    'timeout',
    'initialized',
    'cancelled',
    'success',
    'write-failure',
    'codex',
    'agy'
  ])('leaves stderr empty for %s', async (boundary) => {
    const result = await runStartup(boundary);

    expect(result.exit).not.toHaveProperty('startup_diagnostic');
    expect(result.stderr).toBe('');
    if (
      ['initialized', 'cancelled', 'success', 'codex', 'agy'].includes(boundary)
    ) {
      expect(result.read_count).toBe(0);
    }
  });
});

describe('conversation model/effort flags', () => {
  test.each(['natural exit', 'foreign result', 'owned result'])(
    'runs the reserved child to its %s and waits for settlement',
    async (boundary) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-bootstrap-'));
      const dir = path.join(root, 'attempt');
      const attempt_id = 'reserved-worker';
      const launcher = fileURLToPath(
        new URL('./hub-attempt-start.js', import.meta.url)
      );
      fs.writeFileSync(path.join(root, 'herdr'), '#!/bin/sh\nexit 0\n', {
        mode: 0o700
      });
      reserveHubCommand(dir, {
        attempt_id,
        bead_id: 'S1',
        cwd: root,
        runner: 'claude',
        automatic: true,
        stream_job: true,
        command: process.execPath,
        args: [
          '-e',
          boundary === 'natural exit'
            ? 'process.exit(process.env.BDUI_ATTEMPT_ID === "reserved-worker" ? 0 : 1)'
            : 'setTimeout(() => process.exit(0), 1000)'
        ],
        env: { BDUI_ATTEMPT_ID: attempt_id },
        settings: {}
      });
      const child = spawn(process.execPath, [launcher, dir, attempt_id], {
        cwd: root,
        env: {
          ...process.env,
          HERDR_PANE_ID: 'mock-pane',
          PATH: root + path.delimiter + process.env.PATH
        },
        stdio: 'ignore'
      });
      const closed = once(child, 'close');
      try {
        if (boundary !== 'natural exit') {
          const owner = await vi.waitFor(
            () => {
              const record = readHubRecord(dir, 'owner.json', attempt_id);
              expect(record).toBeTruthy();
              return record;
            },
            { timeout: 5000 }
          );
          writeHubRecord(dir, 'stop.json', {
            ...owner,
            bootstrap_pid:
              boundary === 'foreign result'
                ? owner.bootstrap_pid + 1
                : owner.bootstrap_pid,
            evidence: { kind: 'parked', identity: '새 질문' }
          });
        }
        await vi.waitFor(
          () =>
            expect(readHubRecord(dir, 'exit.json', attempt_id)).toMatchObject({
              code: boundary === 'owned result' ? null : 0,
              verdict: { success: false, raw: [] }
            }),
          { timeout: 5000 }
        );

        expect(child.exitCode).toBeNull();
        expect(readHubRecord(dir, 'owner.json', attempt_id)).toMatchObject({
          pane_id: 'mock-pane',
          bead_id: 'S1'
        });
        writeHubRecord(dir, 'release.json', { attempt_id });
        expect((await closed)[0]).toBe(0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await closed;
        }
        removeTempDir(root);
      }
    }
  );

  test('passes the attempt identity through the hub and reserves the runner environment privately', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-command-'));
    const dir = path.join(root, 'attempt');
    const { launcher, runSessionHub } = makeHub();
    const env = { BDUI_ATTEMPT_ID: 'a1', WORKFLOW_BEAD_ID: 'S1' };
    try {
      await launcher.launch({
        ...INPUT,
        key: 'S1',
        attempt_dir: dir,
        attempt_id: 'a1',
        automatic: true,
        env
      });

      expect(openedCommand(runSessionHub)).toEqual([
        process.execPath,
        expect.stringMatching(/hub-attempt-start\.js$/),
        dir,
        'a1'
      ]);
      expect(
        JSON.parse(fs.readFileSync(path.join(dir, 'command.json'), 'utf8'))
      ).toMatchObject({
        bead_id: 'S1',
        attempt_id: 'a1',
        command: '/bin/claude',
        env
      });
      expect(runSessionHub.mock.calls.flat(2)).not.toContain(
        'BDUI_ATTEMPT_ID=a1'
      );
    } finally {
      removeTempDir(root);
    }
  });

  test('puts the conversation flags before the resume arguments', async () => {
    const { launcher, runSessionHub } = makeHub({}, ['--model', 'opus']);

    await launcher.launch(INPUT);

    expect(openedCommand(runSessionHub)).toEqual([
      '/bin/claude',
      '--allow-dangerously-skip-permissions',
      '--permission-mode',
      'bypassPermissions',
      '--no-chrome',
      '--model',
      'opus',
      ...INPUT.commandArgs
    ]);
  });

  test('keeps permission switching available when the launch declines conversation flags', async () => {
    const { launcher, runSessionHub } = makeHub({}, ['--model', 'opus']);

    await launcher.launch({ ...INPUT, conversation_flags: false });

    expect(openedCommand(runSessionHub)).toEqual([
      '/bin/claude',
      '--allow-dangerously-skip-permissions',
      '--permission-mode',
      'bypassPermissions',
      '--no-chrome',
      ...INPUT.commandArgs
    ]);
  });
});

describe('session-hub interactive launch', () => {
  test('reports the exact attempt model delivered to the runner', async () => {
    const { launcher, runSessionHub } = makeHub({}, [
      '--model',
      'claude-opus-5-6'
    ]);

    const result = await launcher.launch({
      ...INPUT,
      conversation_flags: false,
      commandArgs: [
        '--resume',
        'sid',
        '--model',
        'claude-opus-5-5',
        '--append-system-prompt',
        '--model',
        'prompt'
      ]
    });

    expect(result).toMatchObject({
      session: 'launched',
      requested_model_id: 'claude-opus-5-5'
    });
    expect(openedCommand(runSessionHub)).toContain('claude-opus-5-5');
    expect(openedCommand(runSessionHub)).not.toContain('claude-opus-5-6');
  });

  test('starts through the hub when no server or marked window exists', async () => {
    const { launcher, runSessionHub } = makeHub({
      open: { server_started: true, placement: 'session' }
    });

    const result = await launcher.launch(INPUT);

    expect(result).toEqual({
      session: 'launched',
      placement: 'inquiry',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-UI-g4vm',
      pane_id: '%9',
      mux: 'tmux'
    });
    expect(runSessionHub.mock.calls.map(([args]) => args[0])).toEqual([
      'find',
      'open',
      'alive'
    ]);
    expect(runSessionHub.mock.calls.map(([args]) => args[0])).not.toContain(
      'focus'
    );
    expect(runSessionHub.mock.calls[1][0]).toEqual([
      'open',
      '--cwd',
      INPUT.cwd,
      '--window-name',
      INPUT.window_name,
      '--marker-option',
      INPUT.marker,
      '--marker-value',
      INPUT.key,
      '--session',
      INPUT.tmux_session,
      '--',
      '/bin/claude',
      '--allow-dangerously-skip-permissions',
      '--permission-mode',
      'bypassPermissions',
      '--no-chrome',
      ...INPUT.commandArgs
    ]);
    expect(runSessionHub.mock.calls[2][0]).toEqual([
      'alive',
      '--pane',
      '%9',
      '--marker-option',
      INPUT.marker,
      '--marker-value',
      INPUT.key
    ]);
  });

  test.each([
    INQUIRY_PANE_MARKER,
    RESOLVE_PANE_MARKER,
    EXTERNAL_RESUME_PANE_MARKER
  ])('keeps the existing %s marker and caller window name', async (marker) => {
    const { launcher, runSessionHub } = makeHub({
      find: { found: true, ...LOCATION }
    });

    const result = await launcher.launch({ ...INPUT, marker });

    expect(result).toMatchObject({
      session: 'already_running',
      tmux_window: INPUT.window_name
    });
    expect(runSessionHub).toHaveBeenCalledExactlyOnceWith([
      'find',
      '--marker-option',
      marker,
      '--marker-value',
      INPUT.key
    ]);
  });

  test('accepts exists when another caller won the hub opening race', async () => {
    const { launcher } = makeHub({
      open: { status: 'exists', window: '@10' }
    });

    const result = await launcher.launch(INPUT);

    expect(result).toMatchObject({
      session: 'already_running',
      tmux_window: INPUT.window_name
    });
  });

  test('opens a click window in the configured session and selects it', async () => {
    const { launcher, runSessionHub } = makeHub();

    const result = await launcher.launch({ ...INPUT, placement: 'user' });

    expect(result).toMatchObject({
      session: 'launched',
      placement: 'inquiry',
      tmux_session: 'bdui-inquiry'
    });
    expect(runSessionHub.mock.calls[1][0]).toEqual([
      'open',
      '--cwd',
      INPUT.cwd,
      '--window-name',
      INPUT.window_name,
      '--marker-option',
      INPUT.marker,
      '--marker-value',
      INPUT.key,
      '--session',
      INPUT.tmux_session,
      '--',
      '/bin/claude',
      '--allow-dangerously-skip-permissions',
      '--permission-mode',
      'bypassPermissions',
      '--no-chrome',
      ...INPUT.commandArgs
    ]);
    expect(runSessionHub.mock.calls.at(-1)?.[0]).toEqual([
      'focus',
      '--pane',
      '%9'
    ]);
  });

  test('leaves an automatic window in the background', async () => {
    const { launcher, runSessionHub } = makeHub();

    const result = await launcher.launch({ ...INPUT, placement: 'inquiry' });

    expect(result).toMatchObject({ session: 'launched', placement: 'inquiry' });
    expect(runSessionHub.mock.calls[1][0]).toContain('--session');
    expect(runSessionHub.mock.calls.map(([args]) => args[0])).not.toContain(
      'focus'
    );
  });

  test('finds a click window already open in a user session without moving it', async () => {
    const { launcher, runSessionHub } = makeHub({
      find: { found: true, ...LOCATION, tmux_session: 'dev' }
    });

    const result = await launcher.launch({ ...INPUT, placement: 'user' });

    expect(result).toMatchObject({
      session: 'already_running',
      placement: 'user',
      tmux_session: 'dev',
      pane_id: '%9'
    });
    expect(runSessionHub.mock.calls.map(([args]) => args)).toEqual([
      ['find', '--marker-option', INPUT.marker, '--marker-value', INPUT.key],
      ['focus', '--pane', '%9']
    ]);
  });

  test.each([0, 1])(
    'keeps a found click window alive after focus exit %i',
    async (focus_code) => {
      const { launcher, runSessionHub } = makeHub({
        find: { found: true, ...LOCATION },
        focus_code
      });

      const result = await launcher.focusRunning({
        ...INPUT,
        placement: 'user'
      });

      expect(result).toMatchObject({
        ok: true,
        outcome: { session: 'already_running', pane_id: '%9' }
      });
      expect(runSessionHub.mock.calls.at(-1)?.[0]).toEqual([
        'focus',
        '--pane',
        '%9'
      ]);
    }
  );

  test.each([
    ['repo_not_allowed', 'launch_failed:repo_not_allowed', 2],
    ['protected_folder', 'launch_failed:protected_folder', 2],
    ['start_failed', 'launch_failed:exited', 2],
    ['tmux_unavailable', 'mux_unavailable', 3],
    ['mux_unavailable', 'mux_unavailable', 3],
    ['no_mux_server', 'launch_failed:no_mux_server', 3],
    ['mux_error', 'launch_failed:mux_error', 3],
    ['mux_not_found', 'launch_failed:mux_not_found', 3],
    ['bad_config', 'launch_failed:bad_config', 3],
    ['busy', 'launch_failed:busy', 2]
  ])(
    'maps hub refusal %s without any other call',
    async (code, reason, exit) => {
      const { launcher, runSessionHub } = makeHub();
      runSessionHub.mockResolvedValueOnce(hubReply({ found: false }));
      runSessionHub.mockResolvedValueOnce(
        hubReply({ code, reason: 'refusal', next: '' }, Number(exit))
      );

      const result = await launcher.launch(INPUT);

      expect(result).toEqual({ session: 'not_launched', reason });
      expect(runSessionHub).toHaveBeenCalledTimes(2);
    }
  );

  test.each([
    ['dead', { reason: 'launch_failed:exited' }],
    ['unknown', { reason: 'mux_unavailable', opening_uncertain: true }]
  ])('keeps hub liveness %s distinct', async (alive, expected) => {
    const { launcher } = makeHub({ alive });

    const result = await launcher.launch(INPUT);

    expect(result).toEqual({ session: 'not_launched', ...expected });
  });

  test.each([
    'not JSON',
    'null',
    '[]',
    '{"ok":true}',
    '{"ok":true,"found":true,"pane":"oops"}'
  ])('refuses malformed hub evidence %s', async (stdout) => {
    const { launcher, runSessionHub } = makeHub();
    runSessionHub.mockResolvedValueOnce({ code: 0, stdout, stderr: '' });

    const result = await launcher.launch(INPUT);

    expect(result).toEqual({
      session: 'not_launched',
      reason: 'launch_failed:session_hub_invalid_response'
    });
    expect(runSessionHub).toHaveBeenCalledTimes(1);
  });

  test('does not interpret failed find as an absent pane', async () => {
    const { launcher, runSessionHub } = makeHub();
    runSessionHub.mockResolvedValueOnce(
      hubReply({ code: 'tmux_unavailable' }, 3)
    );

    const result = await launcher.launch(INPUT);

    expect(result).toEqual({
      session: 'not_launched',
      reason: 'mux_unavailable'
    });
    expect(runSessionHub).toHaveBeenCalledTimes(1);
  });

  test('reports a missing hub executable without throwing', async () => {
    const { launcher, runSessionHub } = makeHub();
    runSessionHub.mockRejectedValueOnce(new Error('ENOENT'));

    const result = await launcher.launch(INPUT);

    expect(result).toEqual({
      session: 'not_launched',
      reason: 'launch_failed:session_hub_unavailable'
    });
  });
});

describe('session-hub launch on a non-tmux backend', () => {
  const HERDR = { pane: 'wR:p2', window: 'wR:2', mux: 'herdr' };

  test('keeps the pane handle and backend of an opened window', async () => {
    const { launcher, runSessionHub } = makeHub({ open: HERDR });

    const result = await launcher.launch(INPUT);

    expect(result).toMatchObject({
      session: 'launched',
      pane_id: 'wR:p2',
      mux: 'herdr'
    });
    expect(runSessionHub.mock.calls.at(-1)?.[0]).toEqual([
      'alive',
      '--pane',
      'wR:p2',
      '--marker-option',
      INPUT.marker,
      '--marker-value',
      INPUT.key
    ]);
  });

  test('adopts a found window under its own pane handle and backend', async () => {
    const { launcher } = makeHub({
      find: { found: true, ...LOCATION, ...HERDR }
    });

    const result = await launcher.launch(INPUT);

    expect(result).toMatchObject({
      session: 'already_running',
      pane_id: 'wR:p2',
      mux: 'herdr'
    });
  });

  test('focuses a found click window by its pane handle', async () => {
    const { launcher, runSessionHub } = makeHub({
      find: { found: true, ...LOCATION, ...HERDR, tmux_session: 'dev' }
    });

    await launcher.launch({ ...INPUT, placement: 'user' });

    expect(runSessionHub.mock.calls.at(-1)?.[0]).toEqual([
      'focus',
      '--pane',
      'wR:p2'
    ]);
  });

  test('reads a hub answer without a mux field as tmux', async () => {
    const { launcher } = makeHub({ find: { found: true, ...LOCATION } });

    const result = await launcher.launch(INPUT);

    expect(result).toMatchObject({ session: 'already_running', mux: 'tmux' });
  });
});

/**
 * One hub answer in the old names, or the same answer as a renamed hub
 * writes it.
 */
const SHAPES = /** @type {const} */ ([
  ['old', (/** @type {Record<string, unknown>} */ value) => value],
  ['new', renamedHubFields]
]);

/**
 * A hub whose every answer is written in one name shape.
 *
 * @param {(value: Record<string, unknown>) => Record<string, unknown>} shape
 * @param {Record<string, any>} [script]
 */
function shapedHub(shape, script = {}) {
  const runSessionHub = vi.fn(async (/** @type {string[]} */ args) => {
    if (args[0] === 'find') {
      return hubReply(shape(script.find ?? { found: false }));
    }
    if (args[0] === 'alive') {
      return hubReply({ alive: 'alive' });
    }
    if (args[0] === 'focus') {
      return hubReply({ focused: true });
    }
    if (args[0] === 'locate') {
      return hubReply(shape({ found: true, ...LOCATION, mux: 'herdr' }));
    }
    if (args[0] === 'windows') {
      return hubReply({
        windows: [
          shape({
            ...LOCATION,
            markers: { [INPUT.marker]: INPUT.key },
            dead: false,
            window_name: INPUT.window_name
          })
        ]
      });
    }
    if (args[0] === 'list') {
      return hubReply({
        sessions: [shape({ agent: 'agy', session_id: 'agy-1', pane: '%9' })]
      });
    }
    return hubReply(shape({ status: 'launched', ...LOCATION, ...script.open }));
  });
  const launcher = createTmuxLauncher({
    runSessionHub,
    resolveRunner: () => '/bin/claude',
    launchFlags: () => [],
    log: () => {}
  });
  return { launcher, runSessionHub };
}

describe('hub answer field names (UI-7q3m3)', () => {
  test.each(SHAPES)('opens a window from %s names', async (_name, shape) => {
    const { launcher, runSessionHub } = shapedHub(shape);

    const result = await launcher.launch(INPUT);

    expect(result).toEqual({
      session: 'launched',
      placement: 'inquiry',
      tmux_session: 'bdui-inquiry',
      tmux_window: INPUT.window_name,
      pane_id: '%9',
      mux: 'tmux'
    });
    expect(runSessionHub.mock.calls[2][0].slice(0, 3)).toEqual([
      'alive',
      '--pane',
      '%9'
    ]);
  });

  test.each(SHAPES)(
    'finds a live window from %s names',
    async (_name, shape) => {
      const { launcher, runSessionHub } = shapedHub(shape, {
        find: { found: true, ...LOCATION, tmux_session: 'dev' }
      });

      const result = await launcher.focusRunning({
        ...INPUT,
        placement: 'user'
      });

      expect(result).toMatchObject({
        ok: true,
        outcome: {
          session: 'already_running',
          placement: 'user',
          tmux_session: 'dev',
          pane_id: '%9'
        }
      });
      expect(runSessionHub.mock.calls.at(-1)?.[0]).toEqual([
        'focus',
        '--pane',
        '%9'
      ]);
    }
  );

  test.each(SHAPES)('locates a session from %s names', async (_name, shape) => {
    const { launcher } = shapedHub(shape);

    const result = await launcher.locateSession('sess-1');

    expect(result).toEqual({
      ok: true,
      found: true,
      tmux_session: 'bdui-inquiry',
      pane: '%9',
      mux: 'herdr'
    });
  });

  test.each(SHAPES)(
    'lists marked windows from %s names',
    async (_name, shape) => {
      const { launcher } = shapedHub(shape);

      const result = await launcher.listPanes(INPUT.marker);

      expect(result).toEqual({
        ok: true,
        rows: [
          {
            session: 'bdui-inquiry',
            pane: '%9',
            key: INPUT.key,
            dead: '0',
            mux: 'tmux'
          }
        ]
      });
    }
  );

  test.each(SHAPES)(
    'finds the agy conversation of a pane from %s names',
    async (_name, shape) => {
      const { launcher } = shapedHub(shape);

      const found = await launcher.agySessionId('%9');

      expect(found).toEqual({ ok: true, session_id: 'agy-1' });
    }
  );

  test.each(SHAPES)(
    'accepts a %s-name location with no tab or window',
    async (_name, shape) => {
      const { launcher } = shapedHub(shape, {
        find: { found: true, pane: '%9', tmux_session: 'bdui-inquiry' }
      });

      const result = await launcher.launch(INPUT);

      expect(result).toMatchObject({
        session: 'already_running',
        pane_id: '%9'
      });
    }
  );

  test('prefers the new name when an answer carries both', async () => {
    const { launcher } = shapedHub((value) => value, {
      find: {
        found: true,
        ...LOCATION,
        pane_id: 'wR:p2',
        workspace: 'hub'
      }
    });

    const result = await launcher.launch(INPUT);

    expect(result).toMatchObject({
      session: 'already_running',
      placement: 'user',
      tmux_session: 'hub',
      pane_id: 'wR:p2'
    });
  });
});
