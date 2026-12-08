import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { hubAttemptDirectory, writeHubRecord } from './hub-attempt.js';
import { createQueueStore } from './queue-store.js';
import {
  beadSessionLogPath,
  beadSessionStderrPath,
  workspaceStateDir
} from './state-paths.js';

afterEach(() => vi.unstubAllEnvs());

test('excludes only the two confirmed Worker stops from their lineage across persistence and reload', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-retry-'));
  vi.stubEnv('XDG_STATE_HOME', root);
  vi.stubEnv('CODEX_HOME', root);
  try {
    const repo = path.join(root, 'repo');
    const bead_id = 'B-1';
    const session_id = '01a24b53-c449-71b0-9558-26bc1403382a';
    const date = new Date();
    const day = '2026/12/06';
    const rollout_dir = path.join(root, 'sessions', day);
    fs.mkdirSync(rollout_dir, { recursive: true });
    const rollout = path.join(
      rollout_dir,
      'rollout-test-' + session_id + '.jsonl'
    );
    /** @type {Record<string,any>} */
    const attempts = {};
    const origin = 'A-1';
    for (let i = 1; i <= 4; i++) {
      const attempt_id = 'A-' + i;
      const summary = '작업 ' + i + ' 진행 안내';
      const start = date.getTime() - (5 - i) * 10000;
      const dir = hubAttemptDirectory(repo, attempt_id);
      fs.mkdirSync(dir, { recursive: true });
      writeHubRecord(dir, 'stop.json', { attempt_id, reason: 'no_result' });
      fs.utimesSync(
        path.join(dir, 'stop.json'),
        (start + 1000) / 1000,
        (start + 1000) / 1000
      );
      writeHubRecord(dir, 'exit.json', {
        attempt_id,
        bead_id,
        pane_id: 'w:p1',
        code: null,
        at: start + 1058,
        verdict: {
          success: false,
          reason: i === 3 ? 'turn_failed' : 'no_result',
          summary,
          terminal_result: null,
          blocked: false
        }
      });
      const log = beadSessionLogPath(repo, bead_id, attempt_id);
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(
        log,
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'agent_message', text: summary }
        }) + '\n'
      );
      fs.writeFileSync(beadSessionStderrPath(repo, bead_id, attempt_id), '');
      if (i !== 4) {
        fs.appendFileSync(
          rollout,
          JSON.stringify({
            type: 'response_item',
            timestamp: new Date(start + 500).toISOString(),
            payload: {
              type: 'message',
              role: 'assistant',
              phase: 'commentary',
              content: [{ type: 'output_text', text: summary }]
            }
          }) + '\n'
        );
      }
      attempts[attempt_id] = {
        attempt_id,
        bead_id,
        status: 'retry_wait',
        transport: 'hub',
        hub_phase: 'closed',
        runner: 'codex',
        session_id,
        started_at: start,
        finished_at: start + 2000,
        cause: 'session_failed:no_result',
        cause_detail: { summary },
        interactive: {
          pane_id: 'w:p1',
          mux: 'herdr',
          tmux_session: 'hub',
          tmux_window: bead_id,
          gone_at: start + 2000,
          last_message_excerpt: summary
        },
        retry: {
          cause: 'session_failed:no_result',
          attempts: i,
          max: 3,
          next_at: null,
          origin_attempt_id: origin
        }
      };
    }
    const queue_path = path.join(workspaceStateDir(repo), 'queue.json');
    fs.writeFileSync(
      queue_path,
      JSON.stringify({
        attempts,
        lineages: [
          {
            bead_id,
            origin_attempt_id: origin,
            attempts: 4,
            cause: 'session_failed:no_result',
            next_at: null
          }
        ]
      })
    );

    const store = createQueueStore();
    const queue = store.snapshot(repo);
    expect(Object.values(queue.attempts).map((a) => a.retry?.attempts)).toEqual(
      [0, 0, 1, 2]
    );
    expect(
      Object.values(queue.attempts).map((a) => a.retry?.recorded_attempts)
    ).toEqual([1, 2, 3, 4]);
    expect(queue.lineages[0]).toMatchObject({ attempts: 2, next_at: null });
    store.updateAttempt(repo, {
      attempt_id: 'A-4',
      patch: { dismissed_at: date.getTime() }
    });
    expect(createQueueStore().snapshot(repo).lineages).toEqual(queue.lineages);
    expect(
      createQueueStore().snapshot(repo).attempts['A-4'].retry?.attempts
    ).toBe(2);
  } finally {
    removeTempDir(root);
  }
});
