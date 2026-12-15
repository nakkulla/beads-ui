import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { runBd, runShell } from '../bd.js';
import { commandCpu, forAttempt, startCommandMeter } from './command-cpu.js';

describe.runIf(process.platform === 'darwin')('command CPU on macOS', () => {
  let root = '';
  let stop = () => {};
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'command-cpu-'));
    vi.stubEnv('TMPDIR', root);
    stop = await startCommandMeter();
  });
  afterEach(() => {
    stop();
    commandCpu.drain();
    vi.unstubAllEnvs();
    removeTempDir(root);
  });

  function meter() {
    const dir = fs
      .readdirSync(root)
      .find((name) => name.startsWith('bdui-cpu-'));
    if (!dir) {
      throw new Error('meter missing');
    }
    return path.join(root, dir, 'meter');
  }

  test('runs directly after meter access fails', async () => {
    fs.unlinkSync(meter());

    const result = await runShell('git', ['--version'], { cwd: root });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('git version');
    expect(commandCpu.drain().size).toBe(0);
  });

  test('ignores malformed timing without losing command output', async () => {
    const file = meter();
    fs.unlinkSync(file);
    fs.writeFileSync(file, '#!/bin/sh\necho 1e6 >&3\nexec "$@"\n', {
      mode: 0o700
    });

    const result = await runShell('git', ['--version'], { cwd: root });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('git version');
    expect(commandCpu.drain().size).toBe(0);
  });

  test('times out bd with its descendants and releases the lane', async () => {
    const bin = path.join(root, 'bd');
    fs.writeFileSync(
      bin,
      '#!/bin/sh\necho started\n(sleep 1; echo survived) &\nwait\n',
      { mode: 0o700 }
    );
    vi.stubEnv('BD_BIN', bin);

    const result = await runBd(['show', 'a'], { cwd: root, timeout_ms: 400 });
    fs.writeFileSync(bin, '#!/bin/sh\necho recovered\n');
    const next = await runBd(['show', 'a'], { cwd: root });

    expect(result).toMatchObject({
      code: 124,
      timed_out: true,
      stdout: 'started\n'
    });
    expect(next).toMatchObject({ code: 0, stdout: 'recovered\n' });
  });

  test('keeps overlapping commands in their own attempts across awaits', async () => {
    const ids = ['a', 'b'];

    await Promise.all(
      ids.map((id) =>
        forAttempt(root, id, id + '1', async () => {
          await Promise.resolve();
          return runShell('git', ['--version'], { cwd: root });
        })
      )
    );
    const totals = commandCpu.drain();

    expect(totals.size).toBe(2);
    for (const id of ids) {
      expect(
        totals.get(JSON.stringify([JSON.stringify([root, id]), id + '1']))
      ).toBeGreaterThan(0);
    }
  });
});
