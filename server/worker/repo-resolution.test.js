import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { hubReply } from '../../test/session-hub.js';
import { createBeadTimeline } from './bead-timeline.js';
import { readLastAssistantMessage } from './interactive-progress.js';
import { createQueueStore } from './queue-store.js';
import {
  createFailureConversationLauncher,
  createResolveSession,
  repoOperationFailureContext,
  resolveFailureContext
} from './resolve-session.js';
import { queueFilePath } from './state-paths.js';

let home = '';
beforeEach(() => {
  home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'repo-resolution-'))
  );
  vi.stubEnv('XDG_STATE_HOME', home);
  vi.stubEnv('CODEX_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

/**
 * @param {string} name
 * @param {string[]} ids
 * @param {string} kind
 */
function operation(name, ids, kind = 'deploy') {
  return {
    schema: 1,
    kind,
    repo_id: home,
    attempt_id: 'attempt-' + name,
    state: 'failed',
    subjects: ids.map((bead_id, i) => ({
      bead_id,
      merged_sha: String(i + 1).repeat(40)
    })),
    effective_base_sha: 'a'.repeat(40),
    target_sha: 'b'.repeat(40),
    target_base: 'main',
    source: ids[0] === 'manual' ? 'manual' : 'automatic',
    target: kind === 'verify' ? 'base_only' : undefined,
    script_mode: '100755',
    script_blob_sha: 'c'.repeat(40),
    log_path: path.join(home, name + '.log'),
    failure: {
      code: 'script_failed',
      detail: 'token=private',
      summary: 'token=private',
      fingerprint: 'abc'
    }
  };
}
function seed() {
  const ids = ['UI-1', 'UI-2', 'UI-3'];
  const file = queueFilePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      repo_ops_auto_resolve: true,
      repo_operations: {
        delivery: operation('delivery', ids),
        other: operation('other', ['UI-4']),
        manual: operation('manual', ['manual']),
        verify: operation('verify', ['manual'], 'verify')
      },
      cleanup_failed: Object.fromEntries(
        [...ids, 'UI-4'].map((id, i) => [
          id,
          {
            step: 'repo_operations',
            reason: 'script_failed',
            at: 10 + i,
            deploy_operation_id: i === 3 ? 'other' : 'delivery'
          }
        ])
      )
    })
  );
}

/**
 * @param {'claude'|'codex'|'agy'} [runner]
 * @param {string} [refusal]
 */
function fixture(runner = 'claude', refusal = '') {
  const timeline = createBeadTimeline({ workspace_root: home });
  const store = createQueueStore({ timeline });
  /** @type {string[][]} */
  const calls = [];
  const getConfig = () => ({
    worker_direction_inquiry: { enabled: true },
    worker_result_record: false
  });
  const session = createResolveSession({
    store,
    getConfig,
    bd: { readIssue: async () => null },
    currentRunner: () => runner,
    statFile: () => {
      throw new Error('isolated bridge');
    },
    launchFlags: () => [],
    resolveRunner: () => runner,
    agyModels: {
      checkCredentials: () => false,
      ready: () => true,
      names: () => ['gemini-4-neon-high']
    },
    conversationSettings: () => ({
      auto_launch: true,
      fresh_runtime: 'inherit',
      claude_model: null,
      claude_effort: null,
      codex_model: null,
      codex_effort: null
    }),
    runSessionHub: async (args) => {
      if (args[0] === 'find') {
        return hubReply({ found: false });
      }
      if (args[0] === 'alive') {
        return hubReply({ alive: 'alive' });
      }
      if (args[0] === 'open') {
        calls.push(args);
        if (refusal) {
          return hubReply({ code: refusal }, 2);
        }
        return hubReply({
          status: 'launched',
          tmux_session: 'test',
          pane: '%' + calls.length,
          window: 'resolve'
        });
      }
      return hubReply({});
    }
  });
  const automatic = createFailureConversationLauncher({
    resolveSession: session,
    getConfig,
    autoLaunchEnabled: () => true,
    snapshot: (workspace) => store.snapshot(workspace)
  });
  const queue = () => store.snapshot(home);
  /** @param {string} bead_id */
  const fail = (bead_id) =>
    automatic.launchForBead({ workspace: home, repo: home, bead_id });
  /**
   * @param {string} operation_id
   * @param {string} [repo]
   */
  const click = (operation_id, repo = home) =>
    session.resolveRepoOperation({
      workspace: repo,
      repo,
      operation_id,
      failure: /** @type {any} */ (
        repoOperationFailureContext(queue(), operation_id)
      )
    });
  return { fail, click, store, calls, queue, automatic, timeline, session };
}

test('동시 실패와 클릭을 한 개설로 모은다', async () => {
  seed();
  const alias = path.join(home, 'alias');
  fs.symlinkSync(home, alias);
  const f = fixture();

  await Promise.all([
    f.fail('UI-1'),
    f.fail('UI-2'),
    f.click('manual', alias),
    f.click('verify'),
    f.fail('UI-1')
  ]);

  expect(f.calls).toHaveLength(2);
  expect(Object.values(f.queue().interactive_sessions)).toHaveLength(2);
  expect(
    f.calls.every((args) => args[args.indexOf('--cwd') + 1] === home)
  ).toBe(true);
});

test('답 대기 중 추가된 실패를 다음 진단에서 읽는다', async () => {
  seed();
  const f = fixture();
  await f.fail('UI-1');
  await f.fail('UI-2');
  await f.fail('UI-4');
  await f.click('manual');

  const saved = JSON.parse(fs.readFileSync(queueFilePath(home), 'utf8'))
    .repo_resolutions?.deploy;

  expect(saved?.active.item.beads).toEqual(['UI-1', 'UI-2', 'UI-3']);
  expect(
    saved.pending.map((/** @type {any} */ item) => item.operation_id)
  ).toEqual(['other', 'manual']);
  expect(saved.pending[1].beads).toEqual([]);
  expect(JSON.stringify(saved)).not.toContain('token=private');
  expect(f.calls[0].join(' ')).toContain(queueFilePath(home));
});

test('자동 해소를 끈 뒤 뒤쪽 이슈를 눌러도 가장 먼저 대기한 작업만 답을 받는다', async () => {
  seed();
  const f = fixture();
  await f.fail('UI-1');
  const session_id = String(
    f.queue().interactive_sessions['UI-1:resolve'].session_id
  );
  await f.click('manual');
  await f.fail('UI-4');
  f.store.setRepoOpsAutoResolve(home, {
    expected_revision: f.queue().revision,
    enabled: false
  });
  f.store.removeInteractiveSession(home, 'UI-1:resolve');
  const restarted = fixture();
  await restarted.automatic.reconcileShared(home, {});
  expect(restarted.calls).toHaveLength(0);

  const result = await restarted.session.resolve({
    workspace: home,
    repo: home,
    bead_id: 'UI-4',
    failure:
      /** @type {import('./resolve-session.js').ResolveFailureContext} */ (
        resolveFailureContext(restarted.queue(), 'UI-4', null, home)
      )
  });

  expect(result.session).toBe('launched');
  expect(restarted.store.resolveOpening(home, session_id)?.row).toBe(
    'repo-op:manual'
  );
  expect(
    restarted.queue().interactive_sessions['UI-4:resolve']
  ).toBeUndefined();
  expect(
    restarted.queue().repo_resolutions.deploy?.pending.map((item) => item.row)
  ).toEqual(['UI-4']);
  expect(
    restarted.queue().interactive_sessions['repo-op:manual:resolve']
      .conversation?.result_record_row
  ).toBe('repo-op:manual');
});

test('수동 배포에서 재개하면 이미 해결된 건을 건너뛰고 대기 이슈의 대화를 잇는다', async () => {
  seed();
  const f = fixture();
  await f.click('manual');
  const session_id = String(
    f.queue().interactive_sessions['repo-op:manual:resolve'].session_id
  );
  await f.fail('UI-1');
  await f.fail('UI-4');
  f.store.setRepoOpsAutoResolve(home, {
    expected_revision: f.queue().revision,
    enabled: false
  });
  f.store.removeInteractiveSession(home, 'repo-op:manual:resolve');
  const file = queueFilePath(home);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.repo_operations.delivery.state = 'succeeded';
  fs.writeFileSync(file, JSON.stringify(saved));
  const restarted = fixture();

  const result = await restarted.click('manual');

  expect(result.session).toBe('launched');
  expect(restarted.store.resolveOpening(home, session_id)?.row).toBe('UI-4');
  expect(
    restarted.queue().repo_resolutions.deploy?.pending.map((item) => item.row)
  ).toEqual(['repo-op:manual']);
});

test.each(/** @type {const} */ (['claude', 'codex', 'agy']))(
  '같은 세션의 다음 개설에서 이전 답과 배치 증빙을 거절한다 (%s)',
  async (runner) => {
    seed();
    const f = fixture(runner);
    await f.fail('UI-1');
    const id = 'a8bf2575-a14f-4190-af64-abbbd1c25534';
    const key = 'UI-1:resolve';
    if (runner !== 'claude') {
      f.store.updateInteractiveSession(home, key, { session_id: id });
    }
    const session = String(f.queue().interactive_sessions[key].session_id);
    const previous = /** @type {any} */ (f.store.resolveOpening(home, session));
    expect(f.store.reserveResolvePlacement(previous, home, 'UI-fix')).toBe(
      true
    );
    await f.fail('UI-4');
    f.store.removeInteractiveSession(home, key);

    const next = fixture(runner);
    await next.automatic.reconcileShared(home, {});
    const current = /** @type {any} */ (
      next.store.resolveOpening(home, session)
    );

    expect(next.calls[0]).toContain(session);
    expect(current.row).toBe('UI-4');
    expect(current.opening_id).not.toBe(previous.opening_id);
    expect(next.store.reserveResolvePlacement(previous, home, 'UI-other')).toBe(
      false
    );
    expect(next.store.reserveResolvePlacement(current, home, 'UI-other')).toBe(
      true
    );
    expect(next.store.reserveResolvePlacement(current, home, 'UI-extra')).toBe(
      false
    );
    const file = path.join(home, 'old.jsonl');
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: { content: '보류' }
      }) + '\n'
    );
    expect(
      readLastAssistantMessage({
        provider: 'claude',
        file,
        opening_id: current.opening_id
      })
    ).toBeNull();
    fs.appendFileSync(
      file,
      JSON.stringify({
        type: 'user',
        message: { content: '개설 표식: ' + current.opening_id }
      }) +
        '\n' +
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date().toISOString(),
          message: { content: '보류 · UI-4' }
        }) +
        '\n'
    );
    expect(
      readLastAssistantMessage({
        provider: 'claude',
        file,
        opening_id: current.opening_id
      })?.text
    ).toBe('보류 · UI-4');
  }
);

test('개설 전후와 인계 도중 재시작해도 창과 실행을 중복하지 않는다', async () => {
  seed();
  const first = fixture('claude', 'timeout');
  await first.fail('UI-1');
  const restarted = fixture();

  await restarted.fail('UI-2');
  await restarted.click('manual');

  expect(first.calls).toHaveLength(1);
  expect(restarted.calls).toHaveLength(0);
});

test('세 이슈의 배포 대화를 공유하고 포함된 둘만 정리한다', async () => {
  seed();
  const f = fixture();
  await f.fail('UI-1');
  await f.fail('UI-3');
  const file = queueFilePath(home);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.repo_operations.success = {
    ...operation('success', ['manual']),
    state: 'succeeded',
    exit_code: 0,
    target_sha: 'e'.repeat(40),
    failure: null,
    manual_request: 'manual-later',
    deploy_order: 10,
    started_at: 20,
    finished_at: 30
  };
  data.pr_wait = ['UI-1', 'UI-2', 'UI-3'].map((bead_id, i) => ({
    bead_id,
    merge_sha: String(i + 1).repeat(40),
    added_at: 1
  }));
  fs.writeFileSync(file, JSON.stringify(data));
  const next = fixture();
  next.store.recordSubjectCoverage(home, 'delivery', 'success', [
    'UI-1',
    'UI-2'
  ]);

  const claims = ['UI-1', 'UI-2', 'UI-3', 'UI-2'].map(
    (id) => next.store.claimCoverageResume(home, 'delivery', id).ok
  );

  expect(f.calls).toHaveLength(1);
  expect(claims).toEqual([true, true, false, false]);
  expect(next.queue().cleanup_failed['UI-3']).toBeTruthy();
  expect(next.queue().repo_operations.delivery.state).toBe('failed');
  expect(
    next.store.resolveOpening(
      home,
      String(next.queue().interactive_sessions['UI-1:resolve'].session_id)
    )
  ).toBeNull();
});

test('닫힌 이슈 한 건과 늦은 Discord 연결을 창과 분리해서 기록한다', async () => {
  seed();
  const f = fixture();
  await f.fail('UI-1');
  const session = String(
    f.queue().interactive_sessions['UI-1:resolve'].session_id
  );
  const launcher = {
    readBridgeThreads: () =>
      new Map([
        [
          session,
          {
            thread_id: '2',
            guild_id: '1',
            url: 'https://discord.com/channels/1/2'
          }
        ]
      ]),
    bridgeActive: () => true
  };
  f.store.markInteractiveSessionsSettled(home, 'UI-1', 'bd_closed');

  await f.automatic.reconcileShared(home, launcher);
  await f.fail('UI-4');
  await f.automatic.reconcileShared(home, launcher);
  await f.automatic.reconcileShared(home, launcher);

  expect(f.queue().interactive_sessions['UI-1:resolve'].settled_at).toBeNull();
  for (const id of ['UI-2', 'UI-3', 'UI-4']) {
    expect(
      f.timeline.readTimeline(id).filter((event) => event.discord_url)
    ).toHaveLength(1);
  }
});
