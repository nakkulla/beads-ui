import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RETRY_DEFERRALS } from '../../app/utils/failure-sentences.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createBeadTimeline } from './bead-timeline.js';
import { createChannelNotices } from './channel-notices.js';
import { createDiscordProgress } from './discord-progress.js';
import { createHumanWaitStore } from './human-wait-store.js';
import { createHumanWaitService, parseHumanWait } from './human-wait.js';
import { createLockManager } from './locks.js';
import {
  createNotifier,
  followupLines,
  notifyExternalWaitCompleted,
  notifyWaitReasons
} from './notify.js';
import { createQueueStore } from './queue-store.js';
import { judgeWaitReasons } from './wait-judgment.js';
import { createThreadQuestions } from './worker-delivery.js';

test('routes only the exact Worker command to the bot and never replays an uncertain push', async () => {
  const section = { enabled: true, cmd: ['discord', '--channel', 'worker'] };
  const { calls, spawnImpl } = makeFakeSpawn();
  const discordProgress = vi.fn(async () => null);
  const notifier = createNotifier({
    getConfig: () => ({ worker_notify: section }),
    spawnImpl,
    discordProgress
  });

  await notifier.manualDeploy('시작');
  section.cmd = ['discord', '--channel', 'ops'];
  await notifier.manualDeploy('진행', { channel: '1', id: '2' });
  await notifier.manualDeploy('성공');
  section.enabled = false;
  section.cmd = ['discord', '--channel', 'worker'];
  await notifier.manualDeploy('접수');

  expect(discordProgress).toHaveBeenCalledTimes(1);
  expect(calls.map((call) => call.args)).toEqual([
    ['--channel', 'ops', '성공']
  ]);
});

/**
 * A fake spawn that records every call and hands back a child whose `error`
 * event a test can drive. `unref` is a spy so the fire-and-forget contract is
 * observable.
 */
function makeFakeSpawn() {
  /** @type {Array<{ command: string, args: string[], options: any, child: any }>} */
  const calls = [];
  const spawnImpl = (
    /** @type {string} */ command,
    /** @type {string[]} */ args,
    /** @type {any} */ options
  ) => {
    const child = /** @type {any} */ (new EventEmitter());
    child.unref = vi.fn();
    calls.push({ command, args, options, child });
    return child;
  };
  return { calls, spawnImpl, last: () => calls[calls.length - 1] };
}

/**
 * @param {any} worker_notify
 * @param {{ spawnImpl?: any, log?: any, resolveTitle?: any, listByMetadataField?: any }} [overrides]
 */
function makeNotifier(worker_notify, overrides = {}) {
  return createNotifier({
    getConfig: () => ({ worker_notify }),
    spawnImpl: overrides.spawnImpl,
    resolveTitle: overrides.resolveTitle,
    listByMetadataField: overrides.listByMetadataField,
    log: overrides.log || (() => {})
  });
}

const ENABLED = { enabled: true, cmd: ['discord'] };

describe('wait notification suppression', () => {
  /** @type {string[]} */
  const temporary_roots = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of temporary_roots.splice(0)) {
      removeTempDir(root);
    }
  });

  /** @param {boolean} [enabled] */
  function fixture(enabled = true) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-notify-'));
    temporary_roots.push(root);
    vi.stubEnv('XDG_STATE_HOME', root);
    const timeline = createBeadTimeline({ workspace_root: '/repo' });
    const store = createQueueStore({ timeline });
    const recordTimelineEvent = vi.spyOn(store, 'recordTimelineEvent');
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl }
    );
    // A failed operation's recovery decision: an action_required reason that
    // is no conversation target, so it still speaks through `⚠ … 지연`.
    const wait_reasons = judgeWaitReasons({
      root_dir: '/repo',
      now: 1000,
      queue: {
        repo_operations: {
          op: {
            state: 'failed',
            subjects: [{ bead_id: 'UI-a' }],
            finished_at: 1000,
            failure: { code: 'script_failed', summary: '배포 스크립트 실패' },
            recovery: {
              disposition: 'wait',
              reason: 'unclassified',
              handoff: null
            }
          }
        }
      }
    }).wait_reasons;
    const input = {
      workspace: '/repo',
      repo: '/repo',
      store,
      notifier,
      wait_reasons,
      now: 1000
    };
    return { input, store, spawn, recordTimelineEvent, timeline };
  }

  test.each([
    ['fact', 0, 'sent', 1],
    ['fact', 1, 'failed', 1],
    ['response', 0, undefined, 0]
  ])(
    'records one-shot notification for %s with notifier exit %i',
    async (wait_kind, code, delivery, count) => {
      const { input, spawn } = fixture();
      const issue = { status: 'in_progress', notes: '' };
      const notifier = makeNotifier(ENABLED, {
        spawnImpl: (
          /** @type {string} */ cmd,
          /** @type {string[]} */ args,
          /** @type {any} */ options
        ) => {
          const child = spawn.spawnImpl(cmd, args, options);
          queueMicrotask(() => child.emit('exit', code));
          return child;
        }
      });
      const make = () =>
        createHumanWaitService({
          store: createHumanWaitStore(),
          locks: createLockManager(),
          show: async () => issue,
          authorize: async () => ({
            attempt_id: 'owned',
            identity: { pid: 23, pgid: 23, started_at: 42 }
          }),
          owns: () => true,
          stop: async () => null,
          withdraw: () => null,
          withdrawn: () => true,
          write: async (_row, args) => {
            issue.status = 'deferred';
            issue.notes = args[2].slice('--reason='.length);
            return true;
          },
          timezone: () => 'UTC',
          notifyFactWait: notifier.factWaitConfirmed
        });
      const request = parseHumanWait(
        {
          kind: 'manual',
          wait_kind,
          request_id: 'request',
          bead_id: 'UI-1',
          origin_status: 'in_progress',
          attempt_id: 'owned',
          execution_generation: '42',
          reason: 'Report becomes available',
          expected_date: '2026-12-14'
        },
        input.workspace
      );
      if (!request) {
        throw new Error('test request refused');
      }

      const service = make();
      const submitted = await service.submit(request);
      if (!submitted.record) {
        throw new Error('test request missing');
      }
      await service.schedule(submitted.record);
      await service.schedule(submitted.record);
      await notifyWaitReasons(input);
      const restarted = make();
      restarted.recover(input.workspace);
      const duplicate = await restarted.submit(request);
      if (duplicate.record) {
        await restarted.schedule(duplicate.record);
      }

      expect(duplicate.record).toMatchObject({ stage: 'confirmed' });
      expect(duplicate.record?.notification_status).toBe(delivery);
      expect(spawn.calls).toHaveLength(count);
      if (count) {
        expect(spawn.last().args.join(' ')).toContain('UI-1');
        expect(spawn.last().args.join(' ')).toContain(
          'Report becomes available'
        );
        expect(spawn.last().args.join(' ')).toContain('2026-12-14');
        expect(spawn.last().args.join(' ')).toContain('보류 풀기');
      }
    }
  );

  test('preserves redispatch suppression while refreshing wait judgments', async () => {
    const { input, store } = fixture();
    const key = 'UI-a:redispatch:provider_gate';
    store.claimWaitNotifications('/repo', [key], 500);

    await notifyWaitReasons(input);
    await notifyWaitReasons({ ...input, wait_reasons: [], now: 2000 });

    expect(store.snapshot('/repo').wait_notified).toEqual({ [key]: 500 });
  });

  /**
   * One wait-reason set per verdict path the old `⚠ … 지연` push covered.
   *
   * @param {ReturnType<typeof fixture>} context
   * @param {string} path_name
   */
  function verdictReasons(context, path_name) {
    if (path_name === 'action_required') {
      return context.input.wait_reasons;
    }
    if (path_name === 'overdue') {
      return judgeWaitReasons({
        root_dir: '/repo',
        now: 1000,
        queue: {},
        external_waits: [
          {
            wait_id: 'w-0123456789ab',
            root_dir: '/repo',
            bead_id: 'UI-a',
            owner_kind: 'worker',
            stage: 'hold',
            error_count: 3,
            last_error: 'ssh failed',
            next_observation_at: new Date(2000).toISOString(),
            jobs: []
          }
        ]
      }).wait_reasons;
    }
    // A fork inquiry launched before UI-nuwy kept its delay push until now.
    context.store.appendAttempt('/repo', {
      expected_revision: context.store.snapshot('/repo').revision,
      attempt: {
        attempt_id: 'recovery',
        bead_id: 'UI-a',
        status: 'waiting',
        finished_at: 1000,
        cause_detail: {
          recovery: {
            reason: 'verification',
            classification: 'session_recovery_wait'
          },
          inquiry: { session: 'launched', mode: 'fork', session_id: 'abc' }
        }
      }
    });
    context.store.recordInteractiveSession('/repo', {
      bead_id: 'UI-a',
      kind: 'inquiry',
      provider: 'codex',
      pane_id: '%1',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'UI-a',
      launched_at: 1000,
      state: 'live',
      mode: 'fork',
      turn_state: 'question'
    });
    return judgeWaitReasons({
      root_dir: '/repo',
      queue: context.store.snapshot('/repo'),
      now: 1000
    }).wait_reasons;
  }

  test.each(['action_required', 'overdue', 'legacy fork inquiry'])(
    'sends no notification for any wait reason verdict (%s)',
    async (path_name) => {
      const context = fixture();
      const wait_reasons = verdictReasons(context, path_name);

      await notifyWaitReasons({ ...context.input, wait_reasons });

      expect(wait_reasons.some((reason) => reason.verdict !== 'normal')).toBe(
        true
      );
      expect(context.spawn.calls).toHaveLength(0);
      expect(context.store.snapshot('/repo').wait_notified).toEqual({});
      expect(context.recordTimelineEvent).not.toHaveBeenCalled();
    }
  );

  test('keeps external wait completion events and redispatch keys', async () => {
    const { input, store, spawn, recordTimelineEvent } = fixture();
    const redispatch = 'UI-a:redispatch:provider_gate';
    const legacy_reason = JSON.stringify(['UI-a', 'recovery', 'decision']);
    store.claimWaitNotifications('/repo', [redispatch, legacy_reason], 500);
    await notifyExternalWaitCompleted({
      workspace: '/repo',
      repo: '/repo',
      record: /** @type {any} */ ({
        wait_id: 'w-0123456789ab',
        bead_id: 'UI-a',
        jobs: [{ adapter: 'process', pid: 1234, state: 'COMPLETED' }]
      }),
      store,
      notifier: makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl }),
      now: 600
    });

    await notifyWaitReasons(input);

    expect(store.snapshot('/repo').wait_notified).toEqual({
      [redispatch]: 500,
      'external_wait:w-0123456789ab:complete': 600
    });
    expect(spawn.calls).toHaveLength(1);
    expect(recordTimelineEvent).toHaveBeenCalledExactlyOnceWith(
      '/repo',
      expect.objectContaining({
        kind: 'wait_notified',
        seq: 'external_wait:w-0123456789ab:complete'
      })
    );
  });

  test('sends no park or delay push for a parked decision', async () => {
    const { input, store, spawn } = fixture();
    const wait_reasons = judgeWaitReasons({
      root_dir: '/repo',
      now: 1000,
      queue: {
        attempts: {
          a: {
            attempt_id: 'a',
            bead_id: 'UI-a',
            status: 'parked',
            finished_at: 1000,
            cause_detail: { awaiting_user: '다음 방향 확인' }
          }
        }
      }
    }).wait_reasons;

    await notifyWaitReasons({ ...input, wait_reasons });

    expect(wait_reasons[0]).toMatchObject({
      kind: 'awaiting_user',
      verdict: 'action_required'
    });
    expect(spawn.calls).toHaveLength(0);
    expect(store.snapshot('/repo').wait_notified).toEqual({});
  });

  test.each(['authority', 'no_progress', 'verification'])(
    'sends no delay push for a %s conversation stop across its turns',
    async (reason) => {
      const { input, store, spawn } = fixture();
      store.appendAttempt('/repo', {
        expected_revision: store.snapshot('/repo').revision,
        attempt: {
          attempt_id: 'recovery',
          bead_id: 'UI-a',
          status: 'waiting',
          finished_at: 1000,
          cause_detail: {
            recovery: { reason, classification: 'session_recovery_wait' }
          }
        }
      });
      store.recordInteractiveSession('/repo', {
        bead_id: 'UI-a',
        kind: 'inquiry',
        provider: 'codex',
        pane_id: '%1',
        tmux_session: 'bdui-inquiry',
        tmux_window: 'UI-a',
        launched_at: 1000,
        state: 'live',
        conversation: { stop: `recovery:${reason}` }
      });

      for (const turn_state of ['question', 'running', 'idle']) {
        store.updateInteractiveSession('/repo', 'UI-a:inquiry', {
          turn_state: /** @type {any} */ (turn_state)
        });
        await notifyWaitReasons({
          ...input,
          wait_reasons: judgeWaitReasons({
            root_dir: '/repo',
            queue: store.snapshot('/repo'),
            now: 1000
          }).wait_reasons
        });
      }
      store.removeInteractiveSession('/repo', 'UI-a:inquiry');
      await notifyWaitReasons({
        ...input,
        wait_reasons: judgeWaitReasons({
          root_dir: '/repo',
          queue: store.snapshot('/repo'),
          now: 1000
        }).wait_reasons
      });

      expect(spawn.calls).toHaveLength(0);
    }
  );

  test('notifies external completion once across overdue scans and reload', async () => {
    const { input, store, spawn, recordTimelineEvent } = fixture();
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      bead_id: 'B1',
      jobs: [{ adapter: 'process', pid: 1234, state: 'COMPLETED' }]
    });
    const completion = {
      workspace: '/repo',
      repo: '/repo',
      record,
      store,
      notifier: makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl }),
      now: 1000
    };

    await notifyExternalWaitCompleted(completion);
    await notifyWaitReasons({ ...input, wait_reasons: [] });
    await notifyExternalWaitCompleted({
      ...completion,
      store: createQueueStore()
    });

    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0].args.join(' ')).toContain(
      '✅ 외부 작업 완료 · B1 · 1234 COMPLETED'
    );
    expect(recordTimelineEvent).toHaveBeenCalledWith(
      '/repo',
      expect.objectContaining({
        bead_id: 'B1',
        kind: 'wait_notified',
        seq: 'external_wait:w-0123456789ab:complete'
      })
    );
  });

  /**
   * @param {any} owner
   */
  async function completionMessage(owner) {
    const { store, spawn } = fixture();
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      bead_id: 'B1',
      owner,
      jobs: [{ adapter: 'process', pid: 1234, state: 'COMPLETED' }]
    });

    await notifyExternalWaitCompleted({
      workspace: '/repo',
      repo: '/repo',
      record,
      store,
      notifier: makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl }),
      now: 1000
    });

    return messageOf(spawn.last());
  }

  test('appends the owning session and its resume command to a session-owned completion', async () => {
    const message = await completionMessage({
      kind: 'session',
      session_ref: 'claude:old-session@host; claude:0199aaaa-bbbb-7ccc@host',
      session_pid: 1,
      session_start: 'x'
    });

    expect(message).toBe(
      "✅ 외부 작업 완료 · B1 · 1234 COMPLETED · 세션 claude 0199aaaa\nclaude --resume '0199aaaa-bbbb-7ccc'"
    );
  });

  test('keeps the plain completion message for a worker owner', async () => {
    const message = await completionMessage({
      kind: 'worker',
      attempt_id: 'a'
    });

    expect(message).toBe('✅ 외부 작업 완료 · B1 · 1234 COMPLETED');
  });

  test('keeps the plain completion message for an unsafe session id', async () => {
    const message = await completionMessage({
      kind: 'session',
      session_ref: 'claude:-rm@host',
      session_pid: 1,
      session_start: 'x'
    });

    expect(message).toBe('✅ 외부 작업 완료 · B1 · 1234 COMPLETED');
  });

  /**
   * @param {string} reason
   * @param {Record<string, unknown>} [extra_detail]
   */
  function recoveryWaitReasons(reason, extra_detail = {}) {
    return judgeWaitReasons({
      root_dir: '/repo',
      now: 2_000_000,
      queue: {
        attempts: {
          a: {
            attempt_id: 'a',
            bead_id: 'UI-a',
            status: 'waiting',
            finished_at: 1000,
            cause: 'session_ended_unresolved',
            cause_detail: {
              summary: 'blocker: 승인 대상 자리표시자가 남아 있음',
              recovery: {
                classification: 'session_recovery_wait',
                disposition: 'wait',
                reason,
                policy_schema: 2
              },
              ...extra_detail
            }
          }
        }
      }
    }).wait_reasons;
  }

  test('keeps a stalled recovery without a live conversation out of the suppression keys', async () => {
    const { input, spawn, store } = fixture();
    const wait_reasons = recoveryWaitReasons('authority');
    const stored = /** @type {typeof store} */ (
      /** @type {unknown} */ ({
        ...store,
        snapshot: (/** @type {string} */ workspace) => ({
          ...store.snapshot(workspace),
          attempts: {
            a: {
              attempt_id: 'a',
              bead_id: 'UI-a',
              status: 'waiting',
              cause_detail: { recovery: { reason: 'authority' } }
            }
          }
        })
      })
    );

    await notifyWaitReasons({ ...input, store: stored, wait_reasons });

    expect(wait_reasons[0].verdict).toBe('action_required');
    expect(store.snapshot('/repo').wait_notified).toEqual({});
    expect(spawn.calls).toHaveLength(0);
  });

  test('sends no wait notification for a provider recovery wait', async () => {
    const { input, spawn, store } = fixture();
    const wait_reasons = recoveryWaitReasons('provider');

    await notifyWaitReasons({ ...input, wait_reasons });

    expect(Object.keys(store.snapshot('/repo').wait_notified)).toHaveLength(0);
    expect(spawn.calls).toHaveLength(0);
  });
});

/** The message is the last argument, and the only one after the argv. */
const messageOf = (/** @type {{ args: string[] }} */ call) =>
  call.args[call.args.length - 1];

test('keeps tracked ops senders covered by the sender contract', () => {
  const files = execFileSync(
    'git',
    [
      'grep',
      '-IlE',
      '-e',
      '[\'"`]ops[\'"`]|--channel[=[:space:]]+ops([^[:alnum:]_-]|$)',
      '--',
      'server',
      'repo-ops/script',
      'scripts',
      'bin',
      ':!*.test.*'
    ],
    { encoding: 'utf8' }
  );

  expect(files.trim().split('\n')).toEqual([
    'repo-ops/script/deploy',
    'repo-ops/script/health-watch',
    'repo-ops/script/verify',
    'server/codex-active-return.js',
    'server/codex-credit-store.js',
    'server/index.js',
    'server/worker/notify.js'
  ]);
});

describe('worker/notify argv assembly', () => {
  test.each(
    /** @type {const} */ ([
      'info',
      'warning',
      'failure',
      'outage',
      'recovery',
      'alert'
    ])
  )('passes the complete %s notice to Discord', (kind) => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });
    const message =
      '무슨 일 · 크레딧 사용 확인\n영향 · 오늘 10 크레딧 사용\n할 일 · 없음';

    const sent = notifier.codexCreditNotice(
      kind === 'alert'
        ? { channel: 'alert', message }
        : { channel: 'ops', severity: kind, message }
    );

    expect(sent).toBe(true);
    expect(spawn.calls.map(({ command, args }) => [command, ...args])).toEqual([
      kind === 'alert'
        ? ['discord', '--channel', 'alert', message]
        : ['discord', '--channel', 'ops', '--severity', kind, message]
    ]);
  });

  test.each([{}, { severity: '' }, { severity: 'unknown' }])(
    'logs and rejects an invalid ops notice %j without spawning Discord',
    (fields) => {
      const spawn = makeFakeSpawn();
      const log = vi.fn();
      const notifier = makeNotifier(ENABLED, {
        spawnImpl: spawn.spawnImpl,
        log
      });

      const sent = notifier.codexCreditNotice(
        /** @type {any} */ ({ channel: 'ops', message: 'body', ...fields })
      );

      expect(sent).toBe(false);
      expect(log).toHaveBeenCalledOnce();
      expect(spawn.calls).toEqual([]);
    }
  );

  test('names where a session-lane window opened on the start push', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '세션 레인',
      runner: 'claude',
      model: 'opus',
      repo: '/r/proj',
      kind: 'dispatch',
      session_lane: { tmux_session: 'bdui-inquiry', tmux_window: 'UI-1' }
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 🚀 시작 — UI-1 세션 레인\n▶ 세션 레인 시작 · bdui-inquiry:UI-1\n리포: proj\n실행: claude opus'
    );
  });

  test('late delivery reports a missing commit without suggesting a new execution', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.resultUnconfirmed({
      bead_id: 'UI-1',
      delivery_reason: 'not_contained'
    });

    expect(messageOf(spawn.last())).toContain('기준 브랜치');
    expect(messageOf(spawn.last())).not.toContain('5분');
  });

  test('late delivery shares the owner check instruction with the retry card', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });
    const delivery_reason = 'session_owner_unobservable';

    await notifier.resultUnconfirmed({ bead_id: 'UI-1', delivery_reason });

    expect(messageOf(spawn.last())).toContain(RETRY_DEFERRALS[delivery_reason]);
    expect(messageOf(spawn.last())).not.toContain(delivery_reason);
  });

  test('sends the unconfirmed result to the Worker notification channel', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.resultUnconfirmed({ bead_id: 'UI-1', repo: '/r/proj' });

    expect(messageOf(spawn.last())).toContain('결과 미확인 — UI-1');
    expect(messageOf(spawn.last())).toContain('5분');
    expect(messageOf(spawn.last())).not.toContain('마지막 답 첫 줄');
  });

  test('redacts and limits the unrecognized first line in the notification', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });
    const secret = 'ghp_' + 'x'.repeat(30);

    await notifier.resultUnconfirmed({
      bead_id: 'UI-1',
      first_line: `成공 · PR #467 token=${secret} ${'가'.repeat(200)}\nsecond line`,
      terminal_kind: null
    });

    const message = messageOf(spawn.last());
    expect(message).toContain(
      '결과 줄을 읽지 못했습니다.\n마지막 답 첫 줄: 成공 · PR #467 [redacted] '
    );
    expect(message).not.toContain(secret);
    expect(message).not.toContain('가'.repeat(160));
    expect(message).not.toContain('second line');
    expect(message).toContain('…');
  });

  test('explains that a parsed success is missing delivery evidence', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.resultUnconfirmed({
      bead_id: 'UI-1',
      first_line: '成공 · PR #467',
      terminal_kind: 'success'
    });

    expect(messageOf(spawn.last())).toContain(
      '성공 줄을 읽었으나 게시 증거를 확인하지 못했습니다.\n마지막 답 첫 줄: 成공 · PR #467'
    );
  });

  test('names the startup screen and its conversation window on the startup-wait push', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.startupWait({
      bead_id: 'UI-1',
      title: '세션 레인',
      label: '훅 확인',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'UI-1',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 ⏳ 시작 화면 대기 — UI-1 세션 레인\n시작 화면 대기 · 훅 확인\n대화 세션 창 bdui-inquiry:UI-1\n대화 세션 창에서 선택해야 시작됩니다\n리포: proj'
    );
  });

  test('names the screen, the chosen row and the window on the auto-advance push', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.startupAutoAdvance({
      bead_id: 'UI-1',
      title: '해결 대화',
      heading: 'Choose a theme',
      choice: 'Dark mode',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-UI-1',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 ⏩ 시작 화면 자동 진행 — UI-1 해결 대화\n시작 화면 자동 진행\n화면: Choose a theme\n고른 행: Dark mode\n대화 세션 창 bdui-inquiry:resolve-UI-1\n리포: proj'
    );
  });

  test('sends no auto-advance push while notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: false, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl }
    );

    await notifier.startupAutoAdvance({
      bead_id: 'UI-1',
      title: '해결 대화',
      heading: 'Choose a theme',
      choice: 'Dark mode',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-UI-1',
      repo: '/r/proj'
    });

    expect(spawn.calls).toHaveLength(0);
  });

  test('sends the start event with the transition, bead, repo and exec', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '워커 알림',
      model: 'opus',
      effort: 'high',
      repo: '/Users/me/GitHub/beads-ui',
      kind: 'dispatch'
    });

    const call = spawn.last();
    expect(call.command).toBe('discord');
    expect(call.args).toEqual([
      '🤖 🚀 시작 — UI-1 워커 알림\n리포: beads-ui\n실행: opus / high'
    ]);
  });

  test('names the runner ahead of the model on the exec line', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '워커 알림',
      runner: 'codex',
      model: 'sol',
      effort: 'high',
      speed: 'fast',
      repo: '/r/proj',
      kind: 'dispatch'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 🚀 시작 — UI-1 워커 알림\n리포: proj\n실행: codex sol / high / fast'
    );
  });

  test('names the runner alone when no model or effort resolved', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '워커 알림',
      runner: 'codex',
      repo: '/r/proj',
      kind: 'dispatch'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 🚀 시작 — UI-1 워커 알림\n리포: proj\n실행: codex'
    );
  });

  test('sends no title, colour or quiet flag', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1' });
    await notifier.attemptFailed({ bead_id: 'UI-1', cause: 'verify_failed' });
    await notifier.prWaitEntered({ bead_id: 'UI-1' });
    await notifier.mergeCompleted({ bead_id: 'UI-1' });

    for (const call of spawn.calls) {
      expect(call.args).toHaveLength(1);
      expect(call.args).not.toContain('-t');
      expect(call.args).not.toContain('-c');
      expect(call.args).not.toContain('-q');
    }
  });

  test('names a resume launch as its own transition', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '워커 알림',
      repo: '/r/proj',
      kind: 'resume'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 🚀 재개 — UI-1 워커 알림\n리포: proj'
    );
  });

  test('names a conflict-resolution launch as its own transition', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '워커 알림',
      repo: '/r/proj',
      kind: 'conflict'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 🚀 충돌 해결 — UI-1 워커 알림\n리포: proj'
    );
  });

  test('omits an absent title and absent exec settings', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: null,
      model: null,
      effort: null,
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe('🤖 🚀 시작 — UI-1\n리포: proj');
  });

  test('truncates a bead title that would eat the preview budget', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1', title: '가'.repeat(61) });

    expect(messageOf(spawn.last())).toBe(
      `🤖 🚀 시작 — UI-1 ${'가'.repeat(60)}…`
    );
  });

  test('truncates on code points so a surrogate pair is never split', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1', title: '🚀'.repeat(61) });

    expect(messageOf(spawn.last())).toBe(
      `🤖 🚀 시작 — UI-1 ${'🚀'.repeat(60)}…`
    );
  });

  test('keeps an emoji title within the limit untouched', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1', title: '🚀'.repeat(60) });

    expect(messageOf(spawn.last())).toBe(
      `🤖 🚀 시작 — UI-1 ${'🚀'.repeat(60)}`
    );
  });

  test('keeps a bead title exactly at the limit intact', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1', title: '가'.repeat(60) });

    expect(messageOf(spawn.last())).toBe(
      `🤖 🚀 시작 — UI-1 ${'가'.repeat(60)}`
    );
  });

  test('sends the failure event with the cause', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle: async () => '워커 알림'
    });

    await notifier.attemptFailed({
      bead_id: 'UI-1',
      cause: 'session_failed:result_count',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 ❌ 실패 — UI-1 워커 알림\n사유: session_failed:result_count\n리포: proj'
    );
  });

  test('carries the blocker cause_detail into the failure message', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptFailed({
      bead_id: 'UI-1',
      cause: 'loud_fail_blocker',
      repo: '/r/proj',
      cause_detail: { reason: 'git_merge_guard', command: 'git merge main' }
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 ❌ 실패 — UI-1\n사유: loud_fail_blocker\n리포: proj\n가드: git_merge_guard\n명령: git merge main'
    );
  });

  test('drops a null command from the cause_detail', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptFailed({
      bead_id: 'UI-1',
      cause: 'loud_fail_blocker',
      repo: '/r/proj',
      cause_detail: { reason: 'git_merge_guard', command: null }
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 ❌ 실패 — UI-1\n사유: loud_fail_blocker\n리포: proj\n가드: git_merge_guard'
    );
  });

  test('sends the pr_wait event with the PR url', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle: async () => '워커 알림'
    });

    await notifier.prWaitEntered({
      bead_id: 'UI-1',
      pr_url: 'https://github.com/o/r/pull/7',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 📬 PR 제출 — UI-1 워커 알림\nhttps://github.com/o/r/pull/7\n리포: proj'
    );
  });

  test('omits an unobserved PR url', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.prWaitEntered({
      bead_id: 'UI-1',
      pr_url: null,
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe('🤖 📬 PR 제출 — UI-1\n리포: proj');
  });

  test('sends the merge event with the PR url', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle: async () => '워커 알림'
    });

    await notifier.mergeCompleted({
      bead_id: 'UI-1',
      pr_url: 'https://github.com/o/r/pull/7',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 ✅ 머지 완료 — UI-1 워커 알림\nhttps://github.com/o/r/pull/7\n리포: proj'
    );
  });

  test('omits an unknown PR url and repo from the merge message', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.mergeCompleted({
      bead_id: 'UI-1',
      pr_url: null,
      repo: null
    });

    expect(messageOf(spawn.last())).toBe('🤖 ✅ 머지 완료 — UI-1');
  });

  test('sends a quick_fix landing with the full head and repo', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.quickfixLanded({
      bead_id: 'UI-1',
      title: '직접 착지',
      head_sha: 'a'.repeat(40),
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe(
      `🤖 ✅ 착지 완료 — UI-1 직접 착지\n착지: ${'a'.repeat(40)}\n리포: proj`
    );
  });

  test.each(['refuted', 'no-delta'])(
    'sends a quick_fix %s close without a landing line',
    async (close_kind) => {
      const spawn = makeFakeSpawn();
      const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

      await notifier.quickfixLanded({ bead_id: 'UI-1', close_kind });

      const message = messageOf(spawn.last());
      expect(message).toBe(`🤖 ✅ 착지 완료 — UI-1\n종결: ${close_kind}`);
      expect(message).not.toContain('착지:');
    }
  );

  test('prefers the landing head over a close kind', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });
    const head_sha = 'b'.repeat(40);

    await notifier.quickfixLanded({
      bead_id: 'UI-1',
      head_sha,
      close_kind: 'refuted'
    });

    const message = messageOf(spawn.last());
    expect(message).toContain(`착지: ${head_sha}`);
    expect(message).not.toContain('종결:');
  });

  describe('self-improvement auto landing lines (UI-jlov)', () => {
    const BASE = `🤖 ✅ 착지 완료 — UI-1\n착지: ${'a'.repeat(40)}\n리포: proj`;

    /** @param {any} self_improvement */
    async function landWith(self_improvement) {
      const spawn = makeFakeSpawn();
      const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

      await notifier.quickfixLanded({
        bead_id: 'UI-1',
        head_sha: 'a'.repeat(40),
        repo: '/r/proj',
        self_improvement
      });

      return messageOf(spawn.last());
    }

    test('names the protected paths a landing touched', async () => {
      const message = await landWith({
        changed: true,
        changed_count: 3,
        protected: ['hooks/a.py', 'docs/adr/x.md']
      });

      expect(message).toBe(
        `${BASE}\n자기개선 자동 수정 · 바뀐 파일 3개\n⚠ 보호 경로 수정: hooks/a.py, docs/adr/x.md`
      );
    });

    test('says no protected path when none was touched', async () => {
      const message = await landWith({
        changed: true,
        changed_count: 2,
        protected: []
      });

      expect(message).toBe(
        `${BASE}\n자기개선 자동 수정 · 바뀐 파일 2개\n보호 경로: 없음`
      );
    });

    test('names the reason when the judgment failed', async () => {
      const message = await landWith({
        changed: true,
        changed_count: 4,
        protected: null,
        reason: 'timeout'
      });

      expect(message).toBe(
        `${BASE}\n자기개선 자동 수정 · 바뀐 파일 4개\n보호 경로: 확인 못 함 (timeout)`
      );
    });

    test('omits the file count when the range is unknown', async () => {
      const message = await landWith({
        changed: true,
        changed_count: null,
        protected: null,
        reason: 'range_unknown'
      });

      expect(message).toBe(
        `${BASE}\n자기개선 자동 수정\n보호 경로: 확인 못 함 (range_unknown)`
      );
    });

    test('adds only the label for a no-change close', async () => {
      const spawn = makeFakeSpawn();
      const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

      await notifier.quickfixLanded({
        bead_id: 'UI-1',
        close_kind: 'no-delta',
        self_improvement: { changed: false }
      });

      expect(messageOf(spawn.last())).toBe(
        '🤖 ✅ 착지 완료 — UI-1\n종결: no-delta\n자기개선 자동 수정'
      );
    });

    test('folds protected paths past five into a count', async () => {
      const paths = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

      const message = await landWith({
        changed: true,
        changed_count: 9,
        protected: paths
      });

      expect(message).toContain('⚠ 보호 경로 수정: a, b, c, d, e 외 2개');
    });

    test('keeps the body unchanged without self_improvement', async () => {
      const message = await landWith(undefined);

      expect(message).toBe(BASE);
    });

    test('keeps the body unchanged for a malformed self_improvement', async () => {
      const message = await landWith({ changed: 'yes' });

      expect(message).toBe(BASE);
    });
  });

  test('spawns the configured command argv without a shell', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: true, cmd: ['/opt/bin/notify', '--to', 'ops'] },
      { spawnImpl: spawn.spawnImpl }
    );

    await notifier.attemptFailed({ bead_id: 'UI-1', cause: 'spawn_failed' });

    const call = spawn.last();
    expect(call.command).toBe('/opt/bin/notify');
    expect(call.args.slice(0, 2)).toEqual(['--to', 'ops']);
  });

  test('detaches and unrefs the child so nothing waits on it', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1' });

    const call = spawn.last();
    expect(call.options).toEqual({ stdio: 'ignore', detached: true });
    expect(call.child.unref).toHaveBeenCalledTimes(1);
  });
});

describe('worker/notify hygiene quiet pushes (dotfiles-yn6rw)', () => {
  test('sends no start push for a hygiene bead', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '정리',
      hygiene: true
    });

    expect(spawn.calls).toHaveLength(0);
  });

  test('sends the start push for a bead without hygiene', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1', title: '정리' });

    expect(spawn.calls).toHaveLength(1);
  });

  test('sends no close push for an idle hygiene close', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.quickfixLanded({
      bead_id: 'UI-1',
      close_kind: 'no-delta',
      hygiene: true,
      close_reason: 'no-delta: 자동 마감 — 실행 항목 없음 (관찰 3·수정 실패 0)'
    });

    expect(spawn.calls).toHaveLength(0);
  });

  test('sends the close push for a hygiene close with another reason', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.quickfixLanded({
      bead_id: 'UI-1',
      close_kind: 'no-delta',
      hygiene: true,
      close_reason: 'no-delta: dotfiles-x1'
    });

    expect(spawn.calls).toHaveLength(1);
  });
});

describe('worker/notify bead title lookup (UI-vb0t)', () => {
  test('reads the bead title for a launch the caller could not name', async () => {
    const spawn = makeFakeSpawn();
    const resolveTitle = vi.fn(async () => '조회된 제목');
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle
    });

    await notifier.attemptStarted({ bead_id: 'UI-1', kind: 'resume' });

    expect(resolveTitle).toHaveBeenCalledWith('UI-1');
    expect(messageOf(spawn.last())).toBe('🤖 🚀 재개 — UI-1 조회된 제목');
  });

  test('skips the lookup when the caller already supplied a title', async () => {
    const spawn = makeFakeSpawn();
    const resolveTitle = vi.fn(async () => '조회된 제목');
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle
    });

    await notifier.attemptStarted({ bead_id: 'UI-1', title: '주어진 제목' });

    expect(resolveTitle).not.toHaveBeenCalled();
    expect(messageOf(spawn.last())).toBe('🤖 🚀 시작 — UI-1 주어진 제목');
  });

  test('sends an id-only headline when the lookup finds nothing', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle: async () => null
    });

    await notifier.mergeCompleted({ bead_id: 'UI-1' });

    expect(messageOf(spawn.last())).toBe('🤖 ✅ 머지 완료 — UI-1');
  });

  test('sends an id-only quick_fix landing when the title is absent', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle: async () => null
    });

    await notifier.quickfixLanded({ bead_id: 'UI-1' });

    expect(messageOf(spawn.last())).toBe('🤖 ✅ 착지 완료 — UI-1');
  });

  test('still sends when the lookup rejects', async () => {
    const spawn = makeFakeSpawn();
    const log = vi.fn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      resolveTitle: async () => {
        throw new Error('bd exploded');
      },
      log
    });

    await notifier.mergeCompleted({ bead_id: 'UI-1' });

    expect(messageOf(spawn.last())).toBe('🤖 ✅ 머지 완료 — UI-1');
    expect(log).toHaveBeenCalled();
  });

  test('reads no title when notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const resolveTitle = vi.fn(async () => '조회된 제목');
    const notifier = makeNotifier(
      { enabled: false, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl, resolveTitle }
    );

    await notifier.attemptStarted({ bead_id: 'UI-1', kind: 'resume' });
    await notifier.attemptFailed({ bead_id: 'UI-1', cause: 'verify_failed' });
    await notifier.prWaitEntered({ bead_id: 'UI-1' });
    await notifier.mergeCompleted({ bead_id: 'UI-1' });
    await notifier.quickfixLanded({ bead_id: 'UI-1' });

    // A disabled notifier is a pure no-op: it must not spend a `bd show` — nor,
    // on the awaited merge path, make the cleanup wait for one.
    expect(resolveTitle).not.toHaveBeenCalled();
    expect(spawn.calls).toHaveLength(0);
  });

  test('sends without a title when no lookup was injected', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.prWaitEntered({ bead_id: 'UI-1' });

    expect(messageOf(spawn.last())).toBe('🤖 📬 PR 제출 — UI-1');
  });
});

describe('worker/notify fail-quiet', () => {
  test('sends nothing when the section is absent', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(undefined, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({ bead_id: 'UI-1' });
    await notifier.attemptFailed({ bead_id: 'UI-1', cause: 'spawn_failed' });
    await notifier.prWaitEntered({ bead_id: 'UI-1' });
    await notifier.mergeCompleted({ bead_id: 'UI-1' });

    expect(spawn.calls).toHaveLength(0);
  });

  test('sends nothing when disabled', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: false, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl }
    );

    await notifier.attemptStarted({ bead_id: 'UI-1' });

    expect(spawn.calls).toHaveLength(0);
  });

  test('sends nothing when the configured cmd is empty', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: true, cmd: [] },
      { spawnImpl: spawn.spawnImpl }
    );

    await notifier.attemptStarted({ bead_id: 'UI-1' });

    expect(spawn.calls).toHaveLength(0);
  });

  test('swallows a config read that throws', async () => {
    const notifier = createNotifier({
      getConfig: () => {
        throw new Error('config exploded');
      },
      spawnImpl: () => {
        throw new Error('must not spawn');
      },
      log: () => {}
    });

    await expect(
      notifier.attemptStarted({ bead_id: 'UI-1' })
    ).resolves.toBeUndefined();
  });

  test('swallows a spawn that throws synchronously', async () => {
    const log = vi.fn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: () => {
        throw new Error('EACCES');
      },
      log
    });

    await expect(
      notifier.attemptFailed({ bead_id: 'UI-1', cause: 'spawn_failed' })
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
  });

  test('resolves a quick_fix landing after spawn throws', async () => {
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: () => {
        throw new Error('EACCES');
      }
    });

    await expect(
      notifier.quickfixLanded({ bead_id: 'UI-1', head_sha: 'abc' })
    ).resolves.toBeUndefined();
  });

  test('swallows the async error event a missing CLI emits', async () => {
    const spawn = makeFakeSpawn();
    const log = vi.fn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl, log });

    await notifier.attemptStarted({ bead_id: 'UI-1' });

    expect(() =>
      spawn
        .last()
        .child.emit(
          'error',
          Object.assign(new Error('spawn discord ENOENT'), { code: 'ENOENT' })
        )
    ).not.toThrow();
    expect(log).toHaveBeenCalled();
  });
});

describe('worker/notify conversation stages (UI-nuwy §3.7)', () => {
  test('technical_wait does not turn a negotiated wait into a user action', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({
      bead_id: 'UI-1',
      stop: 'recovery:no_progress',
      worker_decision: { action: 'wait' }
    });

    expect(spawn.calls).toHaveLength(0);
  });

  test('sends the prerequisite spec headline through the confirm path', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({
      bead_id: 'UI-spec',
      spec_authoring: { originals: ['UI-one', 'UI-two'] },
      session: 'not_launched',
      reason: 'disabled'
    });

    expect(messageOf(spawn.last())).toBe(
      '🙋 스펙 확정 필요 — UI-spec (막힌: UI-one, UI-two)\n자동 열기 꺼짐 · Worker 탭 [스펙 작성 세션]'
    );
  });

  test('says a follow-up spec window stayed closed in the same words', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({
      bead_id: 'UI-spec',
      followup_spec_authoring: { source_id: 'UI-one' },
      session: 'not_launched',
      reason: 'disabled'
    });

    expect(messageOf(spawn.last())).toBe(
      '🙋 후속 스펙 작성 필요 — UI-spec (출처: UI-one)\n자동 열기 꺼짐 · Worker 탭 [스펙 작성 세션]'
    );
  });

  test('names the failure of a spec window that could not open', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({
      bead_id: 'UI-spec',
      spec_authoring: { originals: ['UI-one'] },
      session: 'not_launched',
      reason: 'mux_unavailable'
    });

    expect(messageOf(spawn.last())).toContain(
      '대화를 열지 못함 · mux_unavailable — Worker 탭 [스펙 작성 세션]'
    );
  });

  test.each([true, false])(
    'sends one line for a prerequisite to queue with issue threads %s',
    async (threads) => {
      const spawn = makeFakeSpawn();
      const notifier = createNotifier({
        getConfig: () => ({ worker_notify: ENABLED }),
        spawnImpl: spawn.spawnImpl,
        discordOnly: () => threads,
        log: () => {}
      });

      await notifier.conversationConfirm({
        bead_id: 'UI-small',
        repo: '/r/p',
        direct_placement: { originals: ['UI-one', 'UI-two'] }
      });

      expect(spawn.calls).toHaveLength(1);
      expect(messageOf(spawn.last())).toBe(
        '🙋 선행을 대기열에 올려야 함 — UI-small (막힌: UI-one, UI-two) · 자동 배치 꺼짐'
      );
    }
  );

  test('sends the confirm push with the reason, sentence, window and repo', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({
      bead_id: 'UI-7uid',
      title: '방향 질의 트리거',
      stop: 'awaiting_user=impl_review_conflict:design',
      sentence: 'park: impl_review_conflict:design — 대상: ADR 12',
      session: 'launched',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'UI-7uid',
      repo: '/Users/me/GitHub/beads-ui'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '🙋 확인 필요 — UI-7uid 방향 질의 트리거',
        '이유: 설계 충돌 · impl_review_conflict:design',
        '세션: park: impl_review_conflict:design — 대상: ADR 12',
        '대화: Discord 스레드 · bdui-inquiry:UI-7uid',
        '리포: beads-ui'
      ].join('\n')
    );
  });

  test.each([
    ['recovery:authority', '이유: 범위 충돌'],
    ['recovery:no_progress', '이유: 같은 원인 반복'],
    ['recovery:verification (옛 기록)', '이유: 옛 기록 · recovery:verification']
  ])('names the %s stop as %s', async (stop, line) => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({
      bead_id: 'UI-1',
      stop,
      session: 'launched',
      tmux_session: 's',
      tmux_window: 'UI-1'
    });

    expect(messageOf(spawn.last()).split('\n')[1]).toBe(line);
  });

  test('points at the click exit when no conversation opened', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({
      bead_id: 'UI-1',
      stop: 'recovery:authority',
      session: 'not_launched',
      reason: 'tmux_unavailable'
    });

    expect(messageOf(spawn.last())).toContain(
      '\n대화를 열지 못함 · tmux_unavailable — Worker 탭 [이어하기]'
    );
  });

  test('carries no sender mark on the confirm headline', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationConfirm({ bead_id: 'UI-1', stop: 's' });

    expect(messageOf(spawn.last()).startsWith('🙋 확인 필요 — UI-1')).toBe(
      true
    );
  });

  test('sends the takeover push', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationTakeover({ bead_id: 'UI-1' });

    expect(messageOf(spawn.last())).toBe(
      '🙋 직접 마무리 — UI-1\nWorker는 정산만 관찰'
    );
  });

  test('names a conversation return launch with its decision and exec', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.attemptStarted({
      bead_id: 'UI-1',
      title: '워커 알림',
      runner: 'codex',
      model: 'sol',
      effort: 'high',
      speed: 'default',
      repo: '/r/proj',
      kind: 'conversation_return',
      decision: '인계 · 범위 확장 승인'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '↪ 인계 — UI-1 워커 알림',
        '결정: 인계 · 범위 확장 승인',
        '실행: codex sol / high / default',
        '리포: proj'
      ].join('\n')
    );
  });

  test('names the exit a failure handoff ran on the resumed push', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationResumed({
      bead_id: 'UI-1',
      title: '워커 알림',
      decision: '인계 · 배포 스크립트를 고쳤다',
      action: '정리 재시도',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '↪ 인계 — UI-1 워커 알림',
        '결정: 인계 · 배포 스크립트를 고쳤다',
        '실행: 정리 재시도',
        '리포: proj'
      ].join('\n')
    );
  });

  test('titles the push of an exit an automatic proceed line started', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conversationResumed({
      bead_id: 'UI-1',
      title: '워커 알림',
      decision: '자동 진행 · 실패 단계 재실행 — 되돌리기: 없음 — 같은 커밋',
      action: '정리 재시도',
      repo: '/r/proj',
      auto_proceed: true
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '↪ 자동 진행 — UI-1 워커 알림',
        '결정: 자동 진행 · 실패 단계 재실행 — 되돌리기: 없음 — 같은 커밋',
        '실행: 정리 재시도',
        '리포: proj'
      ].join('\n')
    );
  });

  test('sends nothing from the conversation pushes when notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: false, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl }
    );

    const sent = await Promise.all([
      notifier.conversationConfirm({ bead_id: 'UI-1' }),
      notifier.conversationTakeover({ bead_id: 'UI-1' }),
      notifier.conversationResumed({ bead_id: 'UI-1' })
    ]);

    expect(sent).toEqual([false, false, false]);
    expect(spawn.calls).toHaveLength(0);
  });

  test('resolves a conversation push after spawn throws', async () => {
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: () => {
        throw new Error('spawn exploded');
      }
    });

    const sent = await notifier.conversationTakeover({ bead_id: 'UI-1' });

    expect(sent).toBe(false);
  });
});

describe('worker/notify awaiting_user transition (UI-7uid §3.5)', () => {
  test('names the launched inquiry session, its conversation window and the bridge', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.awaitingUser({
      bead_id: 'UI-7uid',
      title: '방향 질의 트리거',
      awaiting_user: 'spec_review_stale:revise',
      stale_kind: 'adr_conflict',
      branch: 'stale',
      session: 'launched',
      mode: 'fork',
      session_id: '12345678-aaaa-bbbb-cccc-dddddddddddd',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'UI-7uid',
      bridge_active: true,
      repo: '/Users/me/GitHub/beads-ui'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '🤖 ⏸️ 파킹 — UI-7uid 방향 질의 트리거',
        '파킹: spec_review_stale:revise (adr_conflict)',
        '문의 세션: stale · launched · fork 12345678',
        '브리지: 활성',
        '리포: beads-ui'
      ].join('\n')
    );
  });

  test('reports an inquiry session that was already running', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.awaitingUser({
      bead_id: 'UI-7uid',
      title: '방향 질의 트리거',
      awaiting_user: 'plan_approval_stale:revise',
      stale_kind: 'intent_conflict',
      branch: 'stale',
      session: 'already_running',
      tmux_window: 'UI-7uid',
      bridge_active: false,
      repo: '/r/beads-ui'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '🤖 ⏸️ 파킹 — UI-7uid 방향 질의 트리거',
        '파킹: plan_approval_stale:revise (intent_conflict)',
        '문의 세션: stale · already_running · UI-7uid',
        '브리지: 비활성 — 질문은 대화 세션 창에서 직접 답',
        '리포: beads-ui'
      ].join('\n')
    );
  });

  test('points at the click disposition when no session was launched', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.awaitingUser({
      bead_id: 'UI-7uid',
      title: '방향 질의 트리거',
      awaiting_user: 'spec_review_stale:revise',
      stale_kind: null,
      branch: 'stale',
      session: 'not_launched',
      reason: 'stale_kind_missing',
      bridge_active: true,
      repo: '/r/beads-ui'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '🤖 ⏸️ 파킹 — UI-7uid 방향 질의 트리거',
        '파킹: spec_review_stale:revise',
        '문의 세션: stale · not_launched · stale_kind_missing',
        '처분: Worker 탭 [이어하기] · [폐기]',
        '브리지: 활성',
        '리포: beads-ui'
      ].join('\n')
    );
  });

  test('reports a missing parked attempt record', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.awaitingUser({
      bead_id: 'UI-7uid',
      awaiting_user: 'impl_review_conflict:design',
      branch: 'impl_conflict',
      session: 'not_launched',
      reason: 'attempt_unavailable'
    });

    expect(messageOf(spawn.last())).toContain(
      '문의 세션: impl_conflict · not_launched · attempt_unavailable'
    );
  });

  test('sends nothing when notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: false, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl }
    );

    await notifier.awaitingUser({
      bead_id: 'UI-7uid',
      awaiting_user: 'spec_review_stale:revise',
      session: 'launched',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'UI-7uid'
    });

    expect(spawn.calls).toHaveLength(0);
  });

  test('swallows a spawn that throws', async () => {
    const log = vi.fn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: () => {
        throw new Error('EACCES');
      },
      log
    });

    await expect(
      notifier.awaitingUser({
        bead_id: 'UI-7uid',
        awaiting_user: 'spec_review_stale:revise',
        session: 'already_running'
      })
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
  });
});

describe('worker/notify needs_human transition', () => {
  test('sends hold rows with the merge hold headline', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.hold({
      bead_id: 'UI-1',
      title: '검증 보류',
      failure_class: '머지 전 검증 실패',
      reason: 'script_failed',
      reason_detail: 'build failed',
      next_action: '수정 커밋 push(자동 재검증) 또는 [세션에서 해결]',
      pr_url: 'https://github.com/o/r/pull/7',
      repo: '/repos/beads-ui'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '🤖 ⏸️ 머지 보류 — UI-1 검증 보류',
        '클래스: 머지 전 검증 실패',
        '사유: 스크립트가 0이 아닌 코드로 끝났습니다. (script_failed) — build failed',
        '다음: 수정 커밋 push(자동 재검증) 또는 [세션에서 해결]',
        'https://github.com/o/r/pull/7',
        '리포: beads-ui'
      ].join('\n')
    );
  });
  test('sends the class, cause, next action, PR and repo in one body', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-1',
      title: '워커 알림',
      failure_class: '배포 실패',
      reason: 'cleanup_failed:script_failed',
      reason_detail: 'deploy exited 2',
      next_action: '[세션에서 해결] 또는 [정리 재시도]',
      pr_url: 'https://github.com/o/r/pull/7',
      repo: '/Users/me/GitHub/beads-ui'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '🤖 🙋 확인 필요 · 배포 실패 — UI-1 워커 알림',
        '클래스: 배포 실패',
        '사유: 스크립트가 0이 아닌 코드로 끝났습니다. (cleanup_failed:script_failed) — deploy exited 2',
        '다음: [세션에서 해결] 또는 [정리 재시도]',
        '대화를 열지 못함 — [세션에서 해결]',
        'https://github.com/o/r/pull/7',
        '리포: beads-ui'
      ].join('\n')
    );
  });

  test('drops the absent fields instead of printing them empty', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-2',
      failure_class: '폐기 실패',
      reason: 'attempt_settling'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 🙋 확인 필요 · 폐기 실패 — UI-2\n클래스: 폐기 실패\n사유: attempt_settling\n대화를 열지 못함 — [세션에서 해결]'
    );
  });

  test('says nothing about a conversation for a hold that opens none', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-2',
      failure_class: '검증 보류',
      reason: 'seat_wait_expired:verify-1',
      next_action: '[머지] 재클릭',
      conversation: { session: 'not_due' }
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 🙋 확인 필요 · 검증 보류 — UI-2\n클래스: 검증 보류\n사유: 자원 대기 만료 · 실행 안 됨 (seat_wait_expired:verify-1)\n다음: [머지] 재클릭'
    );
  });

  test('titles a terminal failure with the confirm transition and its class', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-6',
      failure_class: 'post-merge 잡 실패',
      reason: 'job_failed'
    });

    const message = messageOf(spawn.last());
    expect(message.split('\n')[0]).toBe(
      '🤖 🙋 확인 필요 · post-merge 잡 실패 — UI-6'
    );
    expect(message).not.toContain('사람 필요');
  });

  test('preserves the window name on a direct push without options', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-7',
      failure_class: '배포 실패',
      conversation: {
        session: 'already_running',
        tmux_session: 'work',
        tmux_window: 'resolve'
      }
    });

    expect(messageOf(spawn.last()).split('\n')).toContain(
      '대화: Discord 스레드 · work:resolve'
    );
  });

  test('points only to the thread when the open window does not own the failure', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman(
      {
        bead_id: 'UI-7',
        failure_class: '배포 실패',
        conversation: { session: 'already_running', tmux_window: 'unrelated' }
      },
      {
        key: 'notice:UI-7:123456789abcdef0',
        mention: false,
        owns_window: false
      }
    );

    expect(messageOf(spawn.last()).split('\n')).toContain(
      '대화: Discord 스레드'
    );
  });

  test('names the opened conversation window in the conversation line', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-7',
      failure_class: '머지 게이트 보류',
      reason: 'receipt_forged',
      next_action: '[머지] 재클릭 또는 [세션에서 해결]',
      conversation: {
        session: 'launched',
        tmux_session: 'bdui-inquiry',
        tmux_window: 'resolve-UI-7'
      },
      repo: '/repos/beads-ui'
    });

    expect(messageOf(spawn.last())).toBe(
      [
        '🤖 🙋 확인 필요 · 머지 게이트 보류 — UI-7',
        '클래스: 머지 게이트 보류',
        '사유: receipt_forged',
        '다음: [머지] 재클릭 또는 [세션에서 해결]',
        '대화: Discord 스레드 · bdui-inquiry:resolve-UI-7',
        '리포: beads-ui'
      ].join('\n')
    );
  });

  test('UI-qyr9 keeps an unconfirmed startup in the one terminal failure notification', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-7',
      failure_class: '배포 실패',
      conversation: {
        session: 'launched',
        tmux_session: 'bdui-inquiry',
        tmux_window: 'resolve-UI-7',
        startup: { state: 'unconfirmed', reason: 'timeout' }
      }
    });

    expect(spawn.calls).toHaveLength(1);
    expect(messageOf(spawn.last())).toContain(
      '대화: 시작 확인 못함 · timeout · bdui-inquiry:resolve-UI-7'
    );
    expect(messageOf(spawn.last())).not.toContain('Discord 스레드');
  });

  test('prints the fallback line when the conversation did not open', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-8',
      failure_class: '수동 배포 실패',
      reason: 'script_failed',
      conversation: { session: 'not_launched', reason: 'tmux_unavailable' }
    });

    expect(messageOf(spawn.last()).split('\n')).toContain(
      '대화를 열지 못함 — [세션에서 해결]'
    );
  });

  test('keeps the merge hold push free of a conversation line', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.hold({
      bead_id: 'UI-9',
      failure_class: '머지 전 검증 실패',
      reason: 'script_failed'
    });

    expect(messageOf(spawn.last())).toBe(
      '🤖 ⏸️ 머지 보류 — UI-9\n클래스: 머지 전 검증 실패\n사유: 스크립트가 0이 아닌 코드로 끝났습니다. (script_failed)'
    );
  });

  test('quotes only the first line of a multi-line cause tail', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman({
      bead_id: 'UI-3',
      failure_class: '정리 중단',
      reason: 'verify_cmd_failed',
      reason_detail: 'FAIL server/x.test.js\n  expected 1\n  received 2'
    });

    expect(messageOf(spawn.last())).toContain(
      '(verify_cmd_failed) — FAIL server/x.test.js'
    );
    expect(messageOf(spawn.last())).not.toContain('received 2');
  });

  test('spawns nothing and reads no title when notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const resolveTitle = vi.fn(async () => '조회된 제목');
    const notifier = makeNotifier(
      { enabled: false, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl, resolveTitle }
    );

    await notifier.needsHuman({
      bead_id: 'UI-4',
      failure_class: '수동 배포 실패',
      reason: 'script_failed'
    });

    expect(spawn.calls).toHaveLength(0);
    expect(resolveTitle).not.toHaveBeenCalled();
  });

  test('resolves after a spawn that throws', async () => {
    const log = vi.fn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: () => {
        throw new Error('EACCES');
      },
      log
    });

    await expect(
      notifier.needsHuman({
        bead_id: 'UI-5',
        failure_class: '폐기 실패',
        reason: 'attempt_settling'
      })
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
  });
});

describe('session-inquiry creation push (UI-gske §3.3)', () => {
  test('sends the base-sync headline with the repo, ref tail, question and link', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.sessionInquiryCreated({
      repo: '/Users/me/GitHub/beads-ui',
      ref_tail: 'main/sync-1',
      summary: '보관한 묶음을 다시 적용할까요?',
      link: 'https://discord.com/channels/1/2'
    });

    expect(spawn.last().args).toEqual([
      '🤖 🙋 확인 필요 · base-sync 사람 필요\n리포: beads-ui\n보관: main/sync-1\n질문: 보관한 묶음을 다시 적용할까요?\nhttps://discord.com/channels/1/2'
    ]);
  });

  test('leaves the link line out when the session has no thread', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.sessionInquiryCreated({
      repo: '/Users/me/GitHub/beads-ui',
      ref_tail: 'main/sync-1',
      summary: '질문',
      link: null
    });

    expect(spawn.last().args[0].split('\n')).toHaveLength(4);
  });
});

describe('worker/notify deploy condition wait (dotfiles-rnyd9)', () => {
  test('sends the wait, the script reason and the next recheck', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.conditionWaitEntered({
      bead_id: 'UI-1',
      summary: 'live checkout has uncommitted edits\nsecond line',
      release:
        '다음 자동 재확인 12:20 · 기한 09/16 11:50 — 지금 다시 돌리려면 [정리 재시도]',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last()).split('\n')).toEqual([
      '🤖 ⏳ 배포 조건 대기 — UI-1',
      '무슨 일 · 배포 스크립트가 외부 조건이 맞지 않아 배포를 멈췄습니다. live checkout has uncommitted edits',
      '영향 · 이 이슈의 배포가 조건이 맞을 때까지 미뤄집니다.',
      '할 일 · 없음 — 다음 자동 재확인 12:20 · 기한 09/16 11:50 — 지금 다시 돌리려면 [정리 재시도]',
      '리포: proj'
    ]);
  });

  test('sends nothing while notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: false },
      { spawnImpl: spawn.spawnImpl }
    );

    await notifier.conditionWaitEntered({ bead_id: 'UI-1', release: 'x' });

    expect(spawn.calls).toHaveLength(0);
  });
});

test('identifies a restored window and asks for its closure', async () => {
  const spawn = makeFakeSpawn();
  const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

  await notifier.restoredWindow({ bead_id: 'UI-1', pane_id: 'wX:pC1' });

  expect(messageOf(spawn.last())).toMatch(
    /UI-1[\s\S]*wX:pC1[\s\S]*복원된 창을 닫아 주세요/
  );
});

test('W4 preserves unsent input and excludes private details from the restored window notice', async () => {
  const spawn = makeFakeSpawn();
  const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

  await notifier.restoredWindow({
    bead_id: 'UI-1',
    pane_id: 'wX:pC1',
    reason: 'user_typing'
  });

  expect(messageOf(spawn.last())).toMatch(
    /UI-1[\s\S]*wX:pC1[\s\S]*작성 중[\s\S]*보관/
  );
});

test.each([
  ['approval_invalid', '승인'],
  ['evidence_invalid', '등록 자료'],
  ['workspace_changed', '작업 폴더'],
  ['delivery_unknown', '전달 결과'],
  ['claim_pending', '인수'],
  ['registration_failed', '등록 복구'],
  ['private-unknown', '재개 상태']
])('W4 sends one safe direct session notice for %s', async (code, reason) => {
  const spawn = makeFakeSpawn();
  const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });
  const notice = {
    bead_id: 'UI-1',
    code,
    next: 'check_session',
    session_id: 'private-session',
    evidence: { path: '/private-file' },
    topic: 'private-topic'
  };

  await notifier.directPrerequisite(notice);

  expect(spawn.calls).toHaveLength(1);
  const message = messageOf(spawn.last());
  expect(message).toContain('⏸️ 직접 세션 재개 확인 필요 — UI-1');
  expect(message).toContain(reason);
  expect(message).toMatch(/(원래 대화|이슈).*확인해 주세요/);
  expect(message).not.toContain(code);
  expect(message).not.toMatch(/private-|check_session/);
});

test('identifies a lost hub connection by issue, reason and window', async () => {
  const spawn = makeFakeSpawn();
  const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

  await notifier.hubUnconfirmed({
    bead_id: 'UI-1',
    reason: 'conflict',
    pane_id: 'wX:pC1'
  });

  expect(messageOf(spawn.last())).toMatch(/UI-1[\s\S]*conflict[\s\S]*wX:pC1/);
});

test('sends the prior window delay with the card evidence and next action', async () => {
  const spawn = makeFakeSpawn();
  const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

  await notifier.priorWindowDelay({
    bead_id: 'UI-1',
    window: { cause: 'query_failed', pane_id: 'wX:pC1' },
    repo: '/r/proj'
  });

  expect(messageOf(spawn.last()).split('\n')).toEqual([
    '🤖 ⏳ 이전 창 정리 대기 — UI-1',
    '이전 창의 상태를 조회하지 못했습니다.',
    'wX:pC1',
    'Herdr 연결을 확인해 주세요.',
    '리포: proj'
  ]);
});

describe('worker/notify GitHub hold (UI-aui8 §3.6, §3.8)', () => {
  test('sends the connection wait with its PR, start, last point and class', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.githubHold({
      bead_id: 'UI-1',
      reason: 'github_unreachable',
      since: new Date(2026, 10, 25, 18, 5).getTime(),
      wait_point: 'verify_recheck',
      failure_class: 'rate_limit',
      pr_url: 'https://github.com/o/r/pull/7',
      repo: '/r/proj'
    });

    expect(messageOf(spawn.last()).split('\n')).toEqual([
      '🤖 ⏳ GitHub 연결 대기 — UI-1',
      '무슨 일 · GitHub에 연결하지 못했습니다.',
      '영향 · 이 PR의 병합이 연결이 돌아올 때까지 미뤄집니다.',
      '할 일 · 없음 — 연결되면 자동으로 이어집니다',
      'https://github.com/o/r/pull/7',
      '대기 시작: 11월 25일 18:05',
      '마지막 실패 지점: 머지 직전 재확인',
      '분류: 호출 한도 (rate_limit)',
      '리포: proj'
    ]);
  });

  test('sends a hold whose head was never read with its class phrase', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.githubHold({
      bead_id: 'UI-1',
      reason: 'github_head_unreadable',
      since: new Date(2026, 10, 25, 9, 0).getTime(),
      wait_point: 'gate_read',
      failure_class: 'auth'
    });

    expect(messageOf(spawn.last()).split('\n')).toEqual([
      '🤖 ⏸️ GitHub 확인 실패 보류 — UI-1',
      '사유: GitHub 인증 실패',
      '보류 시작: 11월 25일 09:00',
      '마지막 실패 지점: 게이트 읽기',
      '분류: 인증 (auth)'
    ]);
  });

  test('sends no GitHub hold while notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(
      { enabled: false },
      { spawnImpl: spawn.spawnImpl }
    );

    await notifier.githubHold({
      bead_id: 'UI-1',
      reason: 'github_unreachable',
      since: 1
    });

    expect(spawn.calls).toHaveLength(0);
  });
});

describe('worker/notify follow-up beads (UI-kd1x)', () => {
  const FOLLOWUPS = [
    {
      id: 'UI-f1',
      title: '첫 후속',
      metadata: { worker_created_from: 'UI-1' }
    },
    {
      id: 'UI-f2',
      title: '둘째 후속',
      metadata: { worker_created_from: 'UI-1' }
    }
  ];
  const FOLLOWUP_LINES = [
    '후속 Bead 2건',
    'UI-f1 — 첫 후속',
    'UI-f2 — 둘째 후속'
  ];

  /** @type {Array<[string, (notifier: any) => Promise<void>, string[]]>} */
  const PUSHES = [
    [
      'prWaitEntered',
      (notifier) =>
        notifier.prWaitEntered({
          bead_id: 'UI-1',
          pr_url: 'https://example.test/pr/1',
          repo: '/r/beads-ui'
        }),
      ['🤖 📬 PR 제출 — UI-1', 'https://example.test/pr/1', '리포: beads-ui']
    ],
    [
      'quickfixLanded',
      (notifier) =>
        notifier.quickfixLanded({
          bead_id: 'UI-1',
          head_sha: 'abc1234',
          repo: '/r/beads-ui'
        }),
      ['🤖 ✅ 착지 완료 — UI-1', '착지: abc1234', '리포: beads-ui']
    ],
    [
      'awaitingUser',
      (notifier) =>
        notifier.awaitingUser({
          bead_id: 'UI-1',
          awaiting_user: 'plan_approval',
          session: 'launched',
          mode: 'fork',
          session_id: '12345678-aaaa',
          bridge_active: true,
          repo: '/r/beads-ui'
        }),
      [
        '🤖 ⏸️ 파킹 — UI-1',
        '파킹: plan_approval',
        '문의 세션: generic · launched · fork 12345678',
        '브리지: 활성',
        '리포: beads-ui'
      ]
    ]
  ];

  test.each(PUSHES)(
    'appends the follow-up lines to the %s body',
    async (_name, push, base_lines) => {
      const spawn = makeFakeSpawn();
      const listByMetadataField = vi.fn(async () => FOLLOWUPS);
      const notifier = makeNotifier(ENABLED, {
        spawnImpl: spawn.spawnImpl,
        listByMetadataField
      });

      await push(notifier);

      expect(listByMetadataField).toHaveBeenCalledWith(
        'worker_created_from',
        'UI-1'
      );
      expect(messageOf(spawn.last())).toBe(
        [...base_lines, ...FOLLOWUP_LINES].join('\n')
      );
    }
  );

  test.each(PUSHES)(
    'keeps the %s body unchanged without follow-ups',
    async (_name, push, base_lines) => {
      const spawn = makeFakeSpawn();
      const notifier = makeNotifier(ENABLED, {
        spawnImpl: spawn.spawnImpl,
        listByMetadataField: async () => []
      });

      await push(notifier);

      expect(messageOf(spawn.last())).toBe(base_lines.join('\n'));
    }
  );

  test.each(PUSHES)(
    'sends the %s push without follow-up lines when the lookup fails',
    async (_name, push, base_lines) => {
      const spawn = makeFakeSpawn();
      const log = vi.fn();
      const notifier = makeNotifier(ENABLED, {
        spawnImpl: spawn.spawnImpl,
        listByMetadataField: async () => {
          throw new Error('bd exploded');
        },
        log
      });

      await push(notifier);

      expect(messageOf(spawn.last())).toBe(base_lines.join('\n'));
      expect(log).toHaveBeenCalled();
    }
  );

  test('drops rows that do not name the bead as their creator', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      listByMetadataField: async () => [
        FOLLOWUPS[0],
        {
          id: 'UI-x',
          title: '남의 후속',
          metadata: { worker_created_from: 'UI-9' }
        },
        {
          id: 'UI-1',
          title: '자기 자신',
          metadata: { worker_created_from: 'UI-1' }
        }
      ]
    });

    await notifier.prWaitEntered({ bead_id: 'UI-1' });

    expect(messageOf(spawn.last())).toBe(
      ['🤖 📬 PR 제출 — UI-1', '후속 Bead 1건', 'UI-f1 — 첫 후속'].join('\n')
    );
  });

  test('looks up no follow-ups when notifications are off', async () => {
    const spawn = makeFakeSpawn();
    const listByMetadataField = vi.fn(async () => FOLLOWUPS);
    const notifier = makeNotifier(
      { enabled: false, cmd: ['discord'] },
      { spawnImpl: spawn.spawnImpl, listByMetadataField }
    );

    await notifier.prWaitEntered({ bead_id: 'UI-1' });
    await notifier.quickfixLanded({ bead_id: 'UI-1' });
    await notifier.awaitingUser({ bead_id: 'UI-1' });

    expect(listByMetadataField).not.toHaveBeenCalled();
    expect(spawn.calls).toHaveLength(0);
  });

  test('leaves the merge push without follow-up lines', async () => {
    const spawn = makeFakeSpawn();
    const listByMetadataField = vi.fn(async () => FOLLOWUPS);
    const notifier = makeNotifier(ENABLED, {
      spawnImpl: spawn.spawnImpl,
      listByMetadataField
    });

    await notifier.mergeCompleted({ bead_id: 'UI-1' });

    expect(messageOf(spawn.last())).toBe('🤖 ✅ 머지 완료 — UI-1');
  });
});

describe('worker/notify follow-up line bound (UI-kd1x)', () => {
  test('names five follow-ups and counts the rest', () => {
    const rows = Array.from({ length: 7 }, (_, index) => ({
      id: `UI-f${index + 1}`,
      title: `후속 ${index + 1}`,
      metadata: { worker_created_from: 'UI-1' }
    }));

    const lines = followupLines(rows, 'UI-1');

    expect(lines).toEqual([
      '후속 Bead 7건',
      'UI-f1 — 후속 1',
      'UI-f2 — 후속 2',
      'UI-f3 — 후속 3',
      'UI-f4 — 후속 4',
      'UI-f5 — 후속 5',
      '외 2건'
    ]);
  });

  test('cuts a long follow-up title like the headline', () => {
    const rows = [
      {
        id: 'UI-f1',
        title: '가'.repeat(80),
        metadata: { worker_created_from: 'UI-1' }
      }
    ];

    const lines = followupLines(rows, 'UI-1');

    expect(lines[1]).toBe(`UI-f1 — ${'가'.repeat(60)}…`);
  });
});

const WORKER_BOT = { enabled: true, cmd: ['discord', '--channel', 'worker'] };
const BOT_MESSAGE = {
  channel: '111111111111111111',
  id: '333333333333333333'
};

/**
 * A notifier of a repository whose questions go to issue threads, with every
 * post read back as the channel it reached and whether it rings.
 *
 * @param {Partial<Parameters<typeof createNotifier>[0]>} [deps]
 */
function threadedNotifier(deps = {}) {
  /** @type {Array<{ to: string, mention: boolean, text: string }>} */
  const posts = [];
  /** @type {string[][]} */
  const calls = [];
  const notifier = createNotifier({
    getConfig: () => ({ worker_notify: WORKER_BOT }),
    discordOnly: () => true,
    discordProgress: async (text, _edit, _enabled, mention = true) => {
      posts.push({ to: 'worker', mention, text });
      return BOT_MESSAGE;
    },
    spawnImpl: (_command, args) => {
      calls.push([_command, ...args]);
      const flags = args.slice(0, -1);
      const to = String(flags[flags.lastIndexOf('--channel') + 1]);
      posts.push({
        to,
        mention: to === 'worker' && !flags.includes('-q'),
        text: String(args.at(-1))
      });
      return { on() {}, unref() {} };
    },
    log: () => {},
    ...deps
  });
  return { notifier, posts, calls };
}

describe('worker/notify channel routes with issue threads (UI-r7q6)', () => {
  const RINGS = { to: 'worker', mention: true };
  const QUIET = { to: 'worker', mention: false };
  const OPS = { to: 'ops', mention: false };
  const LOG = { to: 'log', mention: false };
  const HOLD = { bead_id: 'UI-1', since: 1, repo: '/r/proj' };

  /** @type {Array<[string, (notifier: any) => Promise<unknown>, { to: string, mention: boolean }]>} */
  const ROUTED = [
    ['a start', (n) => n.attemptStarted({ bead_id: 'UI-1' }), RINGS],
    [
      'a resume',
      (n) => n.attemptStarted({ bead_id: 'UI-1', kind: 'resume' }),
      RINGS
    ],
    [
      'a conflict start',
      (n) => n.attemptStarted({ bead_id: 'UI-1', kind: 'conflict' }),
      RINGS
    ],
    ['a submitted PR', (n) => n.prWaitEntered({ bead_id: 'UI-1' }), RINGS],
    ['a merge', (n) => n.mergeCompleted({ bead_id: 'UI-1' }), RINGS],
    [
      'a landing',
      (n) => n.quickfixLanded({ bead_id: 'UI-1', head_sha: 'abc' }),
      RINGS
    ],
    [
      'a failed attempt',
      (n) => n.attemptFailed({ bead_id: 'UI-1', cause: 'x' }),
      RINGS
    ],
    [
      'a failure the thread does not ask about',
      (n) => n.needsHuman({ bead_id: 'UI-1', failure_class: '배포 실패' }),
      RINGS
    ],
    [
      'a failure the thread asks about',
      (n) =>
        n.needsHuman(
          { bead_id: 'UI-1', failure_class: '배포 실패' },
          { mention: false }
        ),
      QUIET
    ],
    [
      'an unconfirmed result',
      (n) => n.resultUnconfirmed({ bead_id: 'UI-1' }),
      RINGS
    ],
    [
      'a held startup screen',
      (n) => n.startupWait({ bead_id: 'UI-1', label: '폴더 신뢰' }),
      RINGS
    ],
    [
      'a window still being cleared',
      (n) =>
        n.priorWindowDelay({ bead_id: 'UI-1', window: { cause: 'closing' } }),
      RINGS
    ],
    [
      'a base-sync question',
      (n) =>
        n.sessionInquiryCreated({ repo: '/r/p', ref_tail: 'a', summary: 'b' }),
      RINGS
    ],
    [
      'a conversation that did not open',
      (n) =>
        n.conversationConfirm({ bead_id: 'UI-1', session: 'not_launched' }),
      RINGS
    ],
    [
      'a spec session that did not open',
      (n) =>
        n.conversationConfirm({
          bead_id: 'UI-1',
          session: 'not_launched',
          followup_spec_authoring: { source_id: 'UI-0' }
        }),
      RINGS
    ],
    [
      'a spec session the switch kept closed',
      (n) =>
        n.conversationConfirm({
          bead_id: 'UI-1',
          session: 'not_launched',
          reason: 'disabled',
          spec_authoring: { originals: ['UI-0'] }
        }),
      RINGS
    ],
    [
      'a prerequisite a person has to queue',
      (n) =>
        n.conversationConfirm({
          bead_id: 'UI-1',
          direct_placement: { originals: ['UI-0'] }
        }),
      RINGS
    ],
    [
      'a final answer nothing processed',
      (n) =>
        n.conversationConfirm({
          bead_id: 'UI-1',
          session: 'already_running',
          answer_unsettled: true
        }),
      RINGS
    ],
    [
      'an unreadable PR',
      (n) => n.githubHold({ ...HOLD, reason: 'github_head_unreadable' }),
      RINGS
    ],
    [
      'a GitHub connection wait',
      (n) => n.githubHold({ ...HOLD, reason: 'github_unreachable' }),
      OPS
    ],
    [
      'a deploy condition wait',
      (n) => n.conditionWaitEntered({ bead_id: 'UI-1', release: '곧' }),
      OPS
    ],
    [
      'a refused login a person must fix',
      (n) =>
        n.accountRefused({
          bead_id: 'UI-1',
          attempt_id: 'a',
          outcome: 'claude_account_unavailable'
        }),
      RINGS
    ],
    ...['hub_window_closing', 'worktree_still_owned', 'provider_gate'].map(
      (outcome) =>
        /** @type {[string, (notifier: any) => Promise<unknown>, any]} */ ([
          `a refused login waiting on ${outcome}`,
          (n) =>
            n.accountRefused({ bead_id: 'UI-1', attempt_id: 'a', outcome }),
          OPS
        ])
    ),
    [
      'a finished external job of the Worker',
      (n) => n.externalWaitCompleted({ bead_id: 'UI-1', headline: 'ok' }),
      LOG
    ],
    [
      'a finished external job of a session',
      (n) =>
        n.externalWaitCompleted({
          bead_id: 'UI-1',
          headline: 'ok',
          session: { label: 'claude 1', resume_command: 'claude --resume 1' }
        }),
      RINGS
    ],
    [
      'an answered startup screen',
      (n) =>
        n.startupAutoAdvance({ bead_id: 'UI-1', heading: '', choice: '1' }),
      LOG
    ],
    [
      'a handed-back conversation',
      (n) => n.conversationResumed({ bead_id: 'UI-1' }),
      LOG
    ],
    ['a takeover', (n) => n.conversationTakeover({ bead_id: 'UI-1' }), LOG],
    [
      'a provider group',
      (n) => n.postNotice({ name: 'provider_wait:1', text: '⏳' }),
      QUIET
    ],
    [
      'a stopped provider resume',
      (n) =>
        n.postNotice({
          name: 'provider_stop:1',
          text: '🚨',
          mention: true,
          bead_id: 'UI-1'
        }),
      RINGS
    ]
  ];

  test.each(ROUTED)('sends %s to its channel', async (_name, push, route) => {
    const { notifier, posts, calls } = threadedNotifier();

    await push(notifier);

    expect(posts.map(({ to, mention }) => ({ to, mention }))).toEqual([route]);
    if (route.to === 'ops') {
      expect(calls).toEqual([
        [
          ...WORKER_BOT.cmd,
          '--channel',
          'ops',
          '--severity',
          'warning',
          posts[0].text
        ]
      ]);
    } else {
      expect(calls.flat()).not.toContain('--severity');
    }
  });

  /** @type {Array<[string, (notifier: any) => Promise<unknown>]>} */
  const THREAD_ONLY = [
    [
      'an opened conversation',
      (n) => n.conversationConfirm({ bead_id: 'UI-1', session: 'launched' })
    ],
    [
      'a conversation already open',
      (n) =>
        n.conversationConfirm({ bead_id: 'UI-1', session: 'already_running' })
    ],
    [
      'an opened spec session',
      (n) =>
        n.conversationConfirm({
          bead_id: 'UI-1',
          session: 'launched',
          spec_authoring: { originals: ['UI-0'] }
        })
    ],
    [
      'a leaf limit question',
      (n) => n.leafLimitQuestion({ bead_id: 'UI-1', text: '계정?' })
    ]
  ];

  test.each(THREAD_ONLY)('leaves %s to the thread', async (_name, push) => {
    const { notifier, posts } = threadedNotifier();

    await push(notifier);

    expect(posts).toEqual([]);
  });

  test.each(THREAD_ONLY)(
    'still rings for %s without issue threads',
    async (_name, push) => {
      const { notifier, posts } = threadedNotifier({
        discordOnly: () => false
      });

      await push(notifier);

      expect(posts.map(({ to, mention }) => ({ to, mention }))).toEqual([
        RINGS
      ]);
    }
  );

  test('passes the quiet flag to a command that is not the bot channel', async () => {
    const spawn = makeFakeSpawn();
    const notifier = makeNotifier(ENABLED, { spawnImpl: spawn.spawnImpl });

    await notifier.needsHuman(
      { bead_id: 'UI-1', failure_class: '배포 실패' },
      { mention: false }
    );

    expect(spawn.last().args[0]).toBe('-q');
  });

  test('posts and edits manual deploy progress', async () => {
    const discordProgress = vi.fn(async () => BOT_MESSAGE);
    const { notifier } = threadedNotifier({ discordProgress });

    const enabled = notifier.enabled();
    const target = await notifier.manualDeploy('시작');
    await notifier.manualDeploy('2/4', target);

    expect(enabled).toBe(true);
    expect(
      discordProgress.mock.calls.map((/** @type {any[]} */ [text, edit]) => [
        text,
        edit
      ])
    ).toEqual([
      ['시작', null],
      ['2/4', BOT_MESSAGE]
    ]);
  });
});

describe('worker/notify post form (UI-r7q6)', () => {
  test('ends with the saved thread of the issue', async () => {
    const { notifier, posts } = threadedNotifier({
      issueOf: () => ({
        attempt_id: 'UI-1-1',
        thread_url: 'https://discord.com/channels/1/2'
      })
    });

    await notifier.mergeCompleted({ bead_id: 'UI-1', repo: '/r/proj' });

    expect(posts[0].text.split('\n').slice(-2)).toEqual([
      '리포: proj',
      '스레드: https://discord.com/channels/1/2'
    ]);
  });

  test('drops the thread line without a saved thread', async () => {
    const { notifier, posts } = threadedNotifier({
      issueOf: () => ({ attempt_id: 'UI-1-1', thread_url: null })
    });

    await notifier.mergeCompleted({ bead_id: 'UI-1', repo: '/r/proj' });

    expect(posts[0].text).not.toContain('스레드');
  });

  test('says a failure the way its card does and keeps the code', async () => {
    const { notifier, posts } = threadedNotifier();

    await notifier.attemptFailed({
      bead_id: 'UI-1',
      cause: 'verify_failed:gh_observation_failed'
    });

    expect(posts[0].text).toContain(
      '사유: GitHub에서 PR 상태를 읽지 못했습니다. (verify_failed:gh_observation_failed)'
    );
  });

  test.each([
    '/Users/me/GitHub/dotfiles',
    '/Users/me/Library/Mobile Documents/iCloud~md/Documents/dotfiles'
  ])('cuts the local path %s out of a failure', async (local_path) => {
    const { notifier, posts } = threadedNotifier();

    await notifier.needsHuman({
      bead_id: 'UI-1',
      failure_class: '외부 저장소',
      reason: 'foreign_handoff:base_moved',
      reason_detail: `대상 저장소: ${local_path}`
    });

    expect(posts[0].text).toMatch(/— 대상 저장소: dotfiles$/m);
  });

  /** @type {Array<[string, (notifier: any, text: string) => Promise<unknown>]>} */
  const FREE_TEXT = [
    ['title', (n, title) => n.mergeCompleted({ bead_id: 'UI-1', title })],
    [
      'last answer',
      (n, first_line) => n.resultUnconfirmed({ bead_id: 'UI-1', first_line })
    ],
    ['PR address', (n, pr_url) => n.mergeCompleted({ bead_id: 'UI-1', pr_url })]
  ];

  test.each(FREE_TEXT)(
    'keeps paths and credentials out of the %s',
    async (_name, push) => {
      const { notifier, posts } = threadedNotifier();

      await push(
        notifier,
        '/Users/me/GitHub/dotfiles 수정 token=abcdefgh12345678'
      );

      expect(posts[0].text).toContain('dotfiles 수정 [redacted]');
      expect(posts[0].text).not.toContain('/Users/me');
    }
  );

  test('keeps a local path out of a follow-up title', async () => {
    const { notifier, posts } = threadedNotifier({
      listByMetadataField: async () => [
        {
          id: 'UI-2',
          title: '/Users/me/GitHub/dotfiles 정리',
          metadata: { worker_created_from: 'UI-1' }
        }
      ]
    });

    await notifier.prWaitEntered({ bead_id: 'UI-1' });

    expect(posts[0].text).toContain('UI-2 — dotfiles 정리');
  });

  const USER = '222222222222222222';
  const HOSTILE =
    '고침 @everyone @here <@444444444444444444> <@&555555555555555555>';

  test.each([
    ['a ringing command post', 'worker', true],
    ['a quiet command post', 'other', false],
    ['a quiet bot post', 'worker', false],
    ['a ringing bot post', 'manual', true]
  ])('defuses mentions in the title of %s', async (_name, via, mention) => {
    /** @type {string[]} */
    const sent = [];
    const notifier = createNotifier({
      getConfig: () => ({
        worker_notify: via === 'other' ? ENABLED : WORKER_BOT
      }),
      spawnImpl: (_command, args) => {
        sent.push(String(args.at(-1)));
        return { on() {}, unref() {} };
      },
      discordProgress: createDiscordProgress({
        config: async () => ({ channel: BOT_MESSAGE.channel, user: USER }),
        lookup: async () => 'fake-token',
        request: async (_url, options) => {
          sent.push(JSON.parse(String(options.body)).content);
          return Response.json({
            channel_id: BOT_MESSAGE.channel,
            id: BOT_MESSAGE.id
          });
        }
      }),
      log: () => {}
    });

    if (via === 'manual') {
      await notifier.manualDeploy(HOSTILE);
    } else {
      await notifier.needsHuman(
        { bead_id: 'UI-1', title: HOSTILE, failure_class: '배포 실패' },
        { mention }
      );
    }

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('고침 @\u200beveryone');
    expect(sent[0].replace(`\n<@${USER}>`, '')).not.toMatch(
      /@everyone|@here|<@/
    );
  });
});

describe('worker/notify startup screen the thread asks about (UI-r7q6)', () => {
  const OPENED = {
    id: 'e1',
    kind: 'opened',
    delivery_mode: 'discord_only',
    answer: null,
    window_id: 'own-window',
    attempt_id: 'UI-1-1'
  };
  const TRUST = {
    id: 'e2',
    kind: 'trust',
    delivery_mode: 'discord_only',
    answer: 'waiting',
    discord: 'sent',
    window_id: 'own-window',
    attempt_id: 'UI-1-1'
  };
  const SCREEN = {
    bead_id: 'UI-1',
    label: '폴더 신뢰',
    pane_id: 'w1:p1',
    session_id: null,
    attempt_id: 'UI-1-1',
    repo: '/r/proj'
  };

  /** @param {(operation: string, payload: any) => Promise<any>} hub */
  function screenNotifier(hub) {
    const questions = createThreadQuestions({ root_dir: '/r/proj', hub });
    return threadedNotifier({
      windowAsked: (window) => questions.window(window)
    });
  }

  test('stays quiet when the thread waits on the same window', async () => {
    const { notifier, posts } = screenNotifier(async () => ({
      ok: true,
      events: [TRUST, OPENED]
    }));

    await notifier.startupWait(SCREEN);

    expect(posts).toMatchObject([{ to: 'worker', mention: false }]);
  });

  test.each([
    ['sent', 'current', false],
    ['unknown', 'current', false],
    ['failed', 'current', true],
    ['sent', 'earlier', true]
  ])(
    'W6 checks the %s trust card against the %s screen',
    async (discord, worker_startup, mention) => {
      const { notifier, posts } = screenNotifier(async () => ({
        ok: true,
        events: [{ ...TRUST, discord, worker_startup }, OPENED]
      }));

      await notifier.startupWait({ ...SCREEN, startup_fingerprint: 'current' });

      expect(posts).toMatchObject([{ mention }]);
    }
  );

  test('matches a started session through its own terminal', async () => {
    const { notifier, posts } = screenNotifier(async (operation) =>
      operation === 'inspect'
        ? { ok: true, pane_id: 'w1:p1', socket: 's', terminal: 't' }
        : operation === 'find'
          ? { ok: true, window_id: 'own-window' }
          : { ok: true, events: [{ ...TRUST, attempt_id: null }] }
    );

    await notifier.startupWait({ ...SCREEN, session_id: 'sid' });

    expect(posts).toMatchObject([{ mention: false }]);
  });

  test.each([
    ['another window asks', [{ ...TRUST, window_id: 'other-window' }, OPENED]],
    ['the question is answered', [{ ...TRUST, answer: 'answered' }, OPENED]],
    ['its window cannot be matched', [TRUST]]
  ])('rings when %s', async (_name, events) => {
    const { notifier, posts } = screenNotifier(async () => ({
      ok: true,
      events
    }));

    await notifier.startupWait(SCREEN);

    expect(posts).toMatchObject([{ to: 'worker', mention: true }]);
  });

  test('rings after two seconds of a stuck lookup', async () => {
    vi.useFakeTimers();
    try {
      const { notifier, posts } = screenNotifier(() => new Promise(() => {}));

      const sending = notifier.startupWait(SCREEN);
      await vi.advanceTimersByTimeAsync(1999);
      const early = posts.length;
      await vi.advanceTimersByTimeAsync(1);
      await sending;

      expect(early).toBe(0);
      expect(posts).toMatchObject([{ to: 'worker', mention: true }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('worker/notify once per event (UI-r7q6)', () => {
  const PR = 'https://github.com/o/r/pull/7';
  /** @type {string} */
  let root;
  /** @type {any} */
  let section;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-once-'));
    section = WORKER_BOT;
    return () => removeTempDir(root);
  });

  /**
   * Each call reads the record from disk, as a restarted server does.
   *
   * @param {Partial<import('./notify.js').NotifierDeps>} [deps]
   */
  function restarted(deps) {
    return threadedNotifier({
      getConfig: () => ({ worker_notify: section }),
      issueOf: () => ({ attempt_id: 'UI-1-1', thread_url: null }),
      notices: createChannelNotices({
        filePath: () => path.join(root, 'channel-notices.json'),
        log: () => {}
      }),
      ...deps
    });
  }

  /** @type {Array<[string, (notifier: any) => Promise<unknown>]>} */
  const EVENTS = [
    [
      'start',
      (n) => n.attemptStarted({ bead_id: 'UI-1', attempt_id: 'UI-1-1' })
    ],
    ['submitted PR', (n) => n.prWaitEntered({ bead_id: 'UI-1', pr_url: PR })],
    ['merge', (n) => n.mergeCompleted({ bead_id: 'UI-1', pr_url: PR })],
    [
      'landing',
      (n) => n.quickfixLanded({ bead_id: 'UI-1', head_sha: 'abc1234' })
    ],
    [
      'close without a change',
      (n) => n.quickfixLanded({ bead_id: 'UI-1', close_kind: 'no-delta' })
    ],
    [
      'failure',
      (n) =>
        n.needsHuman({
          bead_id: 'UI-1',
          failure_class: '배포 실패',
          reason: 'script_failed'
        })
    ]
  ];

  test.each(EVENTS)('sends one %s across a restart', async (_name, push) => {
    const first = restarted();
    await push(first.notifier);

    const second = restarted();
    await push(second.notifier);

    expect([first.posts.length, second.posts.length]).toEqual([1, 0]);
  });

  test('sends a failure nothing else names once by the key of its wait', async () => {
    const failure = { bead_id: 'UI-1', failure_class: '폐기 실패' };
    /** @type {number[]} */
    const counts = [];

    for (const key of ['notice:1', 'notice:1', 'notice:2']) {
      const { notifier, posts } = threadedNotifier({
        notices: createChannelNotices({
          filePath: () => path.join(root, 'channel-notices.json'),
          log: () => {}
        })
      });
      await notifier.needsHuman(failure, { key });
      counts.push(posts.length);
    }

    expect(counts).toEqual([1, 0, 1]);
  });

  test('sends a repaired PR again only when it newly waits for a merge decision', async () => {
    const { notifier, posts } = restarted();
    await notifier.prWaitEntered({ bead_id: 'UI-1', pr_url: PR });

    await notifier.prWaitEntered({ bead_id: 'UI-1', pr_url: PR });
    const repaired = posts.length;
    await notifier.prWaitEntered({
      bead_id: 'UI-1',
      pr_url: PR,
      merge_decision_wait: true
    });

    expect([repaired, posts.length]).toEqual([1, 2]);
  });

  describe('of a PR whose merge the user decides (UI-yvny §3)', () => {
    const MARKED = {
      mergeDecision: async () => ({ pending: true, reason: '배포 확인' })
    };
    /** The Worker and the direct-session scan know nothing of the mark. */
    const submitted = { bead_id: 'UI-1', pr_url: PR };
    /** The poller read it off the issue. */
    const waiting = {
      ...submitted,
      merge_decision_wait: true,
      merge_decision_reason: '배포 확인'
    };

    test.each([
      ['the submission', submitted],
      ['the wait', waiting]
    ])('names the decision and its reason with %s', async (_name, input) => {
      const { notifier, posts } = restarted(MARKED);

      await notifier.prWaitEntered(input);

      expect(posts[0].text.split('\n')).toContain('병합 결정 대기 — 배포 확인');
    });

    test.each([
      ['the submission', [submitted, waiting]],
      ['the wait', [waiting, submitted]]
    ])(
      'posts once for a PR marked from the start when %s comes first',
      async (_name, inputs) => {
        /** @type {number[]} */
        const counts = [];

        for (const input of inputs) {
          const { notifier, posts } = restarted(MARKED);
          await notifier.prWaitEntered(input);
          counts.push(posts.length);
        }

        expect(counts).toEqual([1, 0]);
      }
    );

    test('does not submit the PR again once the mark is gone', async () => {
      const marked = restarted(MARKED);
      await marked.notifier.prWaitEntered(submitted);
      const cleared = restarted({
        mergeDecision: async () => ({ pending: false, reason: null })
      });

      await cleared.notifier.prWaitEntered(submitted);

      expect(marked.posts[0].text).toContain('병합 결정 대기');
      expect(cleared.posts).toEqual([]);
    });
  });

  test('tells two manual operations with one cause apart', async () => {
    const failure = {
      bead_id: 'manual',
      failure_class: '수동 배포 실패',
      reason: 'script_failed'
    };
    const { notifier, posts } = threadedNotifier({
      issueOf: () => ({ attempt_id: null, thread_url: null }),
      notices: createChannelNotices({
        filePath: () => path.join(root, 'channel-notices.json')
      })
    });

    await notifier.needsHuman({ ...failure, incident: 'op-1' });
    await notifier.needsHuman({ ...failure, incident: 'op-2' });

    expect(posts).toHaveLength(2);
  });

  test('never sends an event that happened while notifications were off', async () => {
    section = { ...WORKER_BOT, enabled: false };
    const off = restarted();
    await off.notifier.prWaitEntered({ bead_id: 'UI-1', pr_url: PR });

    section = WORKER_BOT;
    const on = restarted();
    await on.notifier.prWaitEntered({ bead_id: 'UI-1', pr_url: PR });

    expect([off.posts, on.posts]).toEqual([[], []]);
  });
});
