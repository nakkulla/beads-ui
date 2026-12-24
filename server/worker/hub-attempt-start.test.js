import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  readHubRecord,
  reserveHubCommand,
  writeHubRecord
} from './hub-attempt.js';
import { grantBlock, resumeGrant } from './worker-session.js';

const TEXT = 'main에 push해도 된다.\n대상은 "S1" 하나다.';

/**
 * The transcript each runner leaves: the first instruction, and the control
 * record as the session read it back.
 *
 * @param {'claude'|'agy'} runner
 * @param {string} task_prompt
 * @param {string} control
 */
function transcript(runner, task_prompt, control) {
  const at = new Date().toISOString();
  return runner === 'claude'
    ? [
        {
          type: 'user',
          sessionId: 'sid',
          timestamp: at,
          message: { role: 'user', content: task_prompt }
        },
        {
          type: 'user',
          sessionId: 'sid',
          timestamp: at,
          toolUseResult: { stdout: control },
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'read', content: control }
            ]
          }
        }
      ]
    : [
        {
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          step_index: 1,
          created_at: at,
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: control } }]
        }
      ];
}

test.each(/** @type {const} */ (['claude', 'agy']))(
  'keeps the text of a permission out of the run log of %s',
  async (runner) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-grant-'));
    const dir = path.join(root, 'attempt');
    const attempt_id = 'granted';
    const log_path = path.join(root, 'runner.jsonl');
    const file =
      runner === 'claude'
        ? path.join(root, '.claude/projects/repo/sid.jsonl')
        : path.join(
            root,
            '.gemini/antigravity-cli/brain/sid/.system_generated/logs/transcript_full.jsonl'
          );
    const grant = resumeGrant('stop-1', TEXT, 5);
    const task_prompt = '이어서 진행한다.\n\n' + grantBlock(grant, runner);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(root, 'herdr'), '#!/bin/sh\nexit 0\n', {
      mode: 0o700
    });
    reserveHubCommand(dir, {
      attempt_id,
      bead_id: 'S1',
      cwd: root,
      runner,
      automatic: true,
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30000)'],
      log_path,
      settings: { session_id: 'sid', task_prompt }
    });
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('./hub-attempt-start.js', import.meta.url)),
        dir,
        attempt_id
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          HERDR_PANE_ID: 'mine',
          PATH: root + path.delimiter + process.env.PATH
        },
        stdio: 'ignore'
      }
    );
    const closed = once(child, 'close');
    try {
      await vi.waitFor(
        () =>
          expect(readHubRecord(dir, 'runner.json', attempt_id)).toBeTruthy(),
        { timeout: 10000 }
      );
      const records = transcript(
        runner,
        task_prompt,
        JSON.stringify({ version: 1, grant })
      );
      fs.writeFileSync(
        file,
        records.map((record) => JSON.stringify(record) + '\n').join('')
      );

      const log = await vi.waitFor(
        () => {
          const text = fs.readFileSync(log_path, 'utf8');
          expect(text.split('\n')).toHaveLength(records.length + 1);
          return text;
        },
        { timeout: 10000 }
      );

      expect(log).toContain(grant.id);
      expect(log).not.toContain('push해도');
      expect(readHubRecord(dir, 'turn.json', attempt_id).task_prompt).toBe(
        task_prompt
      );
    } finally {
      writeHubRecord(dir, 'stop.json', { attempt_id });
      writeHubRecord(dir, 'release.json', { attempt_id });
      await closed;
      await removeTempDir(root);
    }
  },
  40000
);
