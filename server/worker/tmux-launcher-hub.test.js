import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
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
