import { expect, test, vi } from 'vitest';
import { awaitRestored, focusAttemptWindow } from './attempt-return.js';

const WS = '/repo';
const SID = 'source';

/**
 * A stopped attempt whose conversation was reopened in pane `%7`.
 *
 * @param {'claude'|'codex'|'agy'} runner
 * @param {{ marked?: string|null, listed?: string|null, pane?: string, alive?: string, connected?: boolean, runtime?: string }} [seen]
 */
function reopened(runner, seen = {}) {
  const pane = seen.pane ?? '%7';
  const launcher = {
    listPanesExtended: vi.fn(async () => ({
      ok: true,
      rows: [
        {
          pane,
          dead: '0',
          session: 'worker',
          window: 'UI-1',
          key: 'UI-1',
          attempt_id: null,
          session_id: seen.marked ?? null,
          agent_runtime: seen.runtime ?? '',
          cwd: `${WS}/.worktrees/UI-1`
        }
      ]
    })),
    agySessionId: vi.fn(async () => ({
      ok: true,
      session_id: seen.listed ?? null
    })),
    sessionInPane: vi.fn(async () => seen.connected ?? false),
    paneAlive: vi.fn(async () => seen.alive ?? 'alive'),
    focusRunning: vi.fn(async (_target, beforeFocus) => {
      await beforeFocus(pane);
      return {
        ok: true,
        outcome: { session: 'already_running', pane_id: pane }
      };
    })
  };
  return {
    launcher: /** @type {any} */ (launcher),
    attempt: {
      attempt_id: 'a-1',
      bead_id: 'UI-1',
      repo: WS,
      runner,
      session_id: SID
    }
  };
}

test.each(/** @type {const} */ (['claude', 'codex', 'agy']))(
  'selects the recorded %s window before it names its session',
  async (runner) => {
    const { launcher, attempt } = reopened(runner);

    const outcome = await focusAttemptWindow(
      launcher,
      attempt,
      async () => {},
      '%7'
    );

    expect(outcome).toMatchObject({ pane_id: '%7' });
  }
);

test('selects a running agy window by the conversation the hub lists', async () => {
  const { launcher, attempt } = reopened('agy', { listed: SID });

  const outcome = await focusAttemptWindow(
    launcher,
    attempt,
    async () => {},
    '%7'
  );

  expect(outcome).toMatchObject({ pane_id: '%7' });
  expect(launcher.sessionInPane).not.toHaveBeenCalled();
});

test.each(
  /** @type {const} */ ([
    ['agy', { listed: 'other' }],
    ['codex', { marked: 'other' }],
    ['codex', { runtime: 'claude' }],
    ['codex', { pane: '%8' }]
  ])
)('leaves a %s window with %j alone', async (runner, seen) => {
  const { launcher, attempt } = reopened(runner, seen);

  const outcome = await focusAttemptWindow(
    launcher,
    attempt,
    async () => {},
    '%7'
  );

  expect(outcome).toBeNull();
  expect(launcher.focusRunning).not.toHaveBeenCalled();
});

test('waits a bounded time for the reopened runner to connect', async () => {
  const { launcher, attempt } = reopened('claude');
  const sleep = vi.fn(async () => {});

  const state = await awaitRestored(launcher, attempt, '%7', sleep);

  expect(state).toBe('waiting');
  expect(sleep).toHaveBeenCalledTimes(16);
});

test('reports a runner that ended while starting', async () => {
  const { launcher, attempt } = reopened('codex', { alive: 'dead' });

  const state = await awaitRestored(launcher, attempt, '%7', async () => {});

  expect(state).toBe('gone');
});
