import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { hubAttemptDirectory, writeHubRecord } from './hub-attempt.js';
import { createQueueStore } from './queue-store.js';
import {
  sessionLaneAwaitsAnswer,
  sessionLaneCommandArgs,
  sessionLaneEnv,
  sessionLaneHoldsWindow,
  sessionLanePaneAlive,
  sessionLaneVerdict,
  sessionLaneWindowRow
} from './session-lane.js';
import { attemptRecordPath, workspaceSlug } from './state-paths.js';
import { createWindowRequests, windowDigest } from './window-request.js';
import { createWorkerSession } from './worker-session.js';

test.each(['live', 'closed', 'archived'])(
  'preserves a %s session lane attempt across a cancelled window handoff',
  async (phase) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-handoff-'));
    vi.stubEnv('XDG_STATE_HOME', home);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    });
    const root_dir = '/workspace/lane';
    const store = createQueueStore();
    const ids = { attempt_id: 'attempt', bead_id: 'S1', session_id: 'thread' };
    const attempt = /** @type {any} */ ({
      ...ids,
      runner: 'codex',
      status: 'paused',
      exec: 'session',
      transport: 'hub',
      interactive: { pane_id: 'p', mux: 'herdr' },
      hub_phase: phase === 'live' ? 'live' : 'closed',
      continuity: { phase: 'paused', slot: false },
      claim_actor: 'original'
    });
    const archived = phase === 'archived';
    if (archived) {
      const file = attemptRecordPath(root_dir, 'S1', 'attempt');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(attempt));
    } else {
      store.appendAttempt(root_dir, {
        expected_revision: store.snapshot(root_dir).revision,
        attempt
      });
    }
    const dir = hubAttemptDirectory(root_dir, 'attempt');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const row = {
      ...ids,
      version: 1,
      root_dir,
      agent: 'codex',
      phase: 'paused',
      active: true,
      slot: null,
      round: 2,
      worktree: '/saved',
      position: 'authority',
      socket: 'socket',
      pane: 'p',
      terminal: 'old',
      decision: { choice: 'yes' },
      stop_id: 'stop',
      paused: true
    };
    writeHubRecord(dir, 'control.json', row);
    const journal = /** @type {any} */ ({
      stage: 'reserving',
      reservation: null
    });
    const hub = vi.fn(async () => ({
      ok: true,
      version: 1,
      window_request: journal
    }));
    const windows = createWindowRequests({ root_dir, store, hub });
    const worker = createWorkerSession({
      root_dir,
      store,
      hub,
      windows,
      authorize: async () => true
    });
    const target = {
      ...ids,
      version: 1,
      workspace_id: workspaceSlug(root_dir),
      operation: 'close-tab',
      binding: 'b'.repeat(64),
      control: windowDigest(row),
      owner: [99, 88],
      target: {
        socket: 'socket',
        pane: 'p',
        terminal: 'new',
        tab: 't',
        workspace: 'w',
        pgid: 99,
        start: '88',
        generation: '1',
        input_gen: '0',
        run_id: 'run'
      }
    };
    const before = store.readAttempt(root_dir, 'S1', 'attempt');
    const inspected = await windows.handle('inspect', { root_dir, ...target });
    journal.request = {
      ...target,
      revision: inspected.revision,
      inactive: archived,
      source: 'notice',
      expires: Date.now() / 1000 + 100,
      receipt: 'receipt',
      fingerprint: 'f'.repeat(64),
      request_id: 'c'.repeat(64)
    };
    const data = { root_dir, ...journal.request };

    const held = await windows.handle('reserve', data);
    const blocked = await worker.observe('attempt', { resume: true });
    Object.assign(journal, {
      stage: 'finishing',
      result: { status: 'refused' },
      reservation: held.reservation
    });
    const finished = await windows.handle('finish', {
      ...data,
      result: journal.result,
      reservation: held.reservation
    });

    expect(inspected.state).toBe(archived ? 'inactive' : 'active');
    if (archived) {
      expect(inspected.busy).toBe(false);
    }
    expect([held.state, blocked.reason, finished.state]).toEqual([
      'reserved',
      'other_operation',
      'finished'
    ]);
    expect(store.readAttempt(root_dir, 'S1', 'attempt')).toEqual(before);
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, 'control.json'), 'utf8'))
    ).toEqual(row);
    expect(hub).toHaveBeenCalledTimes(2);
  }
);

describe('sessionLaneCommandArgs (UI-lbm5 §4.3)', () => {
  test('starts claude on the pre-chosen session id with the contract channel', () => {
    const args = sessionLaneCommandArgs({
      runner: 'claude',
      model: 'opus',
      effort: 'high',
      speed: 'fast',
      session_id: 'sid-1',
      system_prompt: '세션 레인: ...',
      task_prompt: 'Bead X 작업을 계약 네이티브 흐름으로 완료하라.'
    });

    expect(args).toEqual([
      '--session-id',
      'sid-1',
      '--model',
      'opus',
      '--effort',
      'high',
      '--append-system-prompt',
      '세션 레인: ...',
      'Bead X 작업을 계약 네이티브 흐름으로 완료하라.'
    ]);
  });

  test('resumes a claude session by its id', () => {
    const args = sessionLaneCommandArgs({
      runner: 'claude',
      session_id: 'sid-1',
      resume_session_id: 'sid-1',
      system_prompt: 'S',
      task_prompt: 'T'
    });

    expect(args.slice(0, 2)).toEqual(['--resume', 'sid-1']);
    expect(args).not.toContain('--session-id');
  });

  test('prefixes the contract to the first codex input', () => {
    const args = sessionLaneCommandArgs({
      runner: 'codex',
      model: 'sol',
      effort: 'high',
      speed: 'default',
      system_prompt: 'S',
      task_prompt: 'T'
    });

    expect(args).toEqual([
      '-m',
      'sol',
      '-c',
      'model_reasoning_effort=high',
      'S\n\nT'
    ]);
  });

  test('starts codex with the fast service tier', () => {
    const args = sessionLaneCommandArgs({
      runner: 'codex',
      speed: 'fast',
      system_prompt: 'S',
      task_prompt: 'T'
    });

    expect(args).toEqual(['-c', 'service_tier="fast"', 'S\n\nT']);
  });

  test('resumes a codex thread with its flags after the subcommand', () => {
    const args = sessionLaneCommandArgs({
      runner: 'codex',
      model: 'sol',
      speed: 'fast',
      resume_session_id: 'th-1',
      system_prompt: 'S',
      task_prompt: 'T'
    });

    expect(args).toEqual([
      'resume',
      '-m',
      'sol',
      '-c',
      'service_tier="fast"',
      'th-1',
      'S\n\nT'
    ]);
  });

  test('starts agy on its model with the contract prefixed to the first input', () => {
    const args = sessionLaneCommandArgs({
      runner: 'agy',
      model: 'gemini-4-neon-high',
      effort: 'high',
      speed: 'fast',
      system_prompt: 'S',
      task_prompt: 'T'
    });

    expect(args).toEqual(['--model', 'gemini-4-neon-high', '-i', 'S\n\nT']);
  });

  test('resumes an agy conversation by its id', () => {
    const args = sessionLaneCommandArgs({
      runner: 'agy',
      resume_session_id: 'conv-1',
      system_prompt: 'S',
      task_prompt: 'T'
    });

    expect(args).toEqual(['--conversation', 'conv-1', '-i', 'S\n\nT']);
  });
});

describe('sessionLaneEnv (UI-lbm5 §4.3)', () => {
  test('carries the guard, recovery and account layers without Worker markers', () => {
    const env = sessionLaneEnv({
      repo: '/repo',
      bead_id: 'UI-1',
      recovery_env: { BDUI_WORK_RECOVERY_READY: '1' },
      guard_env: {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: '/hooks'
      },
      account_env: {
        CODEX_HOME: '/codex/acct',
        BDUI_ATTEMPT_ID: 'leak',
        BDUI_FORCE_CALLER: 'conversation',
        CLAUDE_HOOK_SUPPRESS: '1'
      }
    });

    expect(env).toEqual({
      WORKFLOW_REPO_ROOT: '/repo',
      WORKFLOW_BEAD_ID: 'UI-1',
      BDUI_WORK_RECOVERY_READY: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/hooks',
      CODEX_HOME: '/codex/acct'
    });
  });
});

describe('sessionLaneVerdict (UI-lbm5 §4.5)', () => {
  test('reads a terminal result line as a headless-shaped verdict', () => {
    expect(sessionLaneVerdict({ first_line: '성공 · PR #3' })).toMatchObject({
      success: true,
      reason: 'ok',
      summary: '성공 · PR #3',
      terminal_result: { kind: 'success' },
      exit: null,
      blocked: false
    });
  });

  test('reads a non-result message as no verdict', () => {
    expect(sessionLaneVerdict({ first_line: '어느 쪽으로 갈까요?' })).toBe(
      null
    );
  });
});

describe('sessionLaneHoldsWindow (UI-mcth §4.1)', () => {
  test.each(['parked', 'failure', 'environment', 'recovery_wait'])(
    'holds the window for a %s result',
    (kind) => {
      expect(sessionLaneHoldsWindow({ kind })).toBe(true);
    }
  );

  test.each(['success', 'waiting_blocks', 'waiting_external', 'base_moved'])(
    'settles a %s result',
    (kind) => {
      expect(sessionLaneHoldsWindow({ kind })).toBe(false);
    }
  );

  test('settles no result line at all', () => {
    expect(sessionLaneHoldsWindow(null)).toBe(false);
  });
});

describe('sessionLaneAwaitsAnswer (UI-lbm5 §4.4)', () => {
  test('waits on a question prompt', () => {
    expect(sessionLaneAwaitsAnswer('question', null)).toBe(true);
  });

  test('waits on an idle turn whose last message is no result line', () => {
    expect(
      sessionLaneAwaitsAnswer('idle', { first_line: '확인 부탁드립니다' })
    ).toBe(true);
  });

  test('does not wait on an idle turn that ended with a settling result line', () => {
    expect(
      sessionLaneAwaitsAnswer('idle', { first_line: '성공 · PR #1' })
    ).toBe(false);
  });

  test.each([
    '파킹 · 판단',
    '실패 · 원인',
    '환경 · 도구',
    '대기 · recovery:authority'
  ])('waits on an idle turn that ended with the hold line %s', (first_line) => {
    expect(sessionLaneAwaitsAnswer('idle', { first_line })).toBe(true);
  });

  test('does not wait while the turn runs', () => {
    expect(sessionLaneAwaitsAnswer('running', { first_line: '진행 중' })).toBe(
      false
    );
  });
});

describe('sessionLanePaneAlive (UI-lbm5 §4.4)', () => {
  test('finds the attempt pane by Bead key and pane id', () => {
    expect(
      sessionLanePaneAlive([{ key: 'UI-1', pane: '%2', dead: '0' }], {
        bead_id: 'UI-1',
        interactive: { pane_id: '%2' }
      })
    ).toBe(true);
  });

  test('reads a dead pane as gone', () => {
    expect(
      sessionLanePaneAlive([{ key: 'UI-1', pane: '%2', dead: '1' }], {
        bead_id: 'UI-1',
        interactive: { pane_id: '%2' }
      })
    ).toBe(false);
  });

  test('reads a live window of the same Bead under a new pane id as the same window', () => {
    expect(
      sessionLanePaneAlive([{ key: 'UI-1', pane: '%5', dead: '0' }], {
        bead_id: 'UI-1',
        interactive: { pane_id: '%2' }
      })
    ).toBe(true);
  });

  test('reads a window of another Bead as gone', () => {
    expect(
      sessionLanePaneAlive([{ key: 'UI-2', pane: '%2', dead: '0' }], {
        bead_id: 'UI-1',
        interactive: { pane_id: '%2' }
      })
    ).toBe(false);
  });
});

describe('sessionLaneWindowRow (UI-3xxa0 AC9)', () => {
  test('rejects a previous attempt in the same Bead and pane', () => {
    const attempt = {
      bead_id: 'UI-1',
      attempt_id: 'child',
      transport: 'hub',
      interactive: { mux: 'herdr', pane_id: 'w1:p2' }
    };
    const rows = [
      {
        key: 'UI-1',
        pane: 'w1:p2',
        dead: '0',
        mux: 'herdr',
        attempt_id: 'parent'
      }
    ];

    const found = sessionLaneWindowRow(rows, attempt);

    expect(found).toBeNull();
  });

  test('reconnects only the reserved attempt after a window move', () => {
    const attempt = { bead_id: 'UI-1', attempt_id: 'child', transport: 'hub' };
    const rows = [
      {
        key: 'UI-1',
        pane: 'w1:p2',
        dead: '0',
        mux: 'herdr',
        attempt_id: 'parent'
      },
      {
        key: 'UI-1',
        pane: 'w2:p3',
        dead: '0',
        mux: 'herdr',
        attempt_id: 'child'
      }
    ];

    const found = sessionLaneWindowRow(rows, attempt);

    expect(found).toBe(rows[1]);
  });

  test('matches a missing marker only with the recorded pane and conversation', () => {
    const attempt = {
      bead_id: 'S1',
      attempt_id: 'a1',
      transport: 'hub',
      session_id: 'c1',
      interactive: { pane_id: 'w2:p3', mux: 'herdr' }
    };
    const pane = {
      key: '',
      dead: '0',
      pane: 'w2:p3',
      mux: 'herdr',
      session_id: 'c1'
    };

    expect(sessionLaneWindowRow([pane], attempt)).toBe(pane);
    expect(
      sessionLaneWindowRow([{ ...pane, session_id: 'c2' }], attempt)
    ).toBeNull();
    expect(
      sessionLaneWindowRow([{ ...pane, pane: 'w1:p3' }], attempt)
    ).toBeNull();
  });

  test('prefers the row matching the recorded mux and pane id', () => {
    const rows = [
      { key: 'UI-1', pane: 'wR:p9', dead: '0', mux: 'herdr' },
      { key: 'UI-1', pane: '%2', dead: '0', mux: 'tmux' }
    ];

    expect(
      sessionLaneWindowRow(rows, {
        bead_id: 'UI-1',
        interactive: { pane_id: '%2' }
      })
    ).toBe(rows[1]);
  });

  test('returns the same-marker window when the recorded pane id is gone', () => {
    const rows = [{ key: 'UI-1', pane: 'wR:p9', dead: '0', mux: 'herdr' }];

    expect(
      sessionLaneWindowRow(rows, {
        bead_id: 'UI-1',
        interactive: { pane_id: 'wR:p2', mux: 'herdr' }
      })
    ).toBe(rows[0]);
  });

  test('ignores a dead window of the Bead', () => {
    expect(
      sessionLaneWindowRow([{ key: 'UI-1', pane: '%2', dead: '1' }], {
        bead_id: 'UI-1',
        interactive: { pane_id: '%2' }
      })
    ).toBeNull();
  });
});
