import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { hubReply } from '../../test/session-hub.js';
import { createBeadTimeline } from './bead-timeline.js';
import { readLastAssistantMessage } from './interactive-progress.js';
import { createLockManager } from './locks.js';
import { createQueueStore } from './queue-store.js';
import { createRepoOperationCoordinator } from './repo-operation-coordinator.js';
import { remainingDeployBlock, resolutionItem } from './repo-resolution.js';
import { operationIncidentFingerprint } from './resolution-ladder.js';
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
 * @param {string} [registered]
 */
function fixture(runner = 'claude', refusal = '', registered) {
  const timeline = createBeadTimeline({ workspace_root: home });
  const store = createQueueStore({ timeline });
  /** @type {string[][]} */
  const calls = [];
  /** @type {string[][]} */
  const finds = [];
  const getConfig = () => ({
    worker_direction_inquiry: { enabled: true },
    worker_result_record: false
  });
  const session = createResolveSession({
    store,
    ...(registered ? { registeredRoots: () => [registered] } : {}),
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
        finds.push(args);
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
  return {
    fail,
    click,
    store,
    calls,
    finds,
    queue,
    automatic,
    timeline,
    session
  };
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

test('등록 경로 자체가 별칭이어도 실경로와 다른 별칭의 예약을 한 큐에 모은다', async () => {
  seed();
  const registered = path.join(home, 'registered');
  const alias = path.join(home, 'alias');
  for (const root of [registered, alias]) {
    fs.symlinkSync(home, root);
    fs.mkdirSync(path.dirname(queueFilePath(root)), { recursive: true });
    fs.copyFileSync(queueFilePath(home), queueFilePath(root));
  }
  const f = fixture('claude', '', registered);

  await Promise.all([
    f.fail('UI-1'),
    f.click('manual', alias),
    f.click('manual', registered)
  ]);

  expect(f.calls).toHaveLength(1);
  expect(
    f.store.snapshot(registered).repo_resolutions.deploy?.pending
  ).toHaveLength(1);
  expect(f.store.snapshot(home).repo_resolutions).toEqual({});
  expect(f.store.snapshot(alias).repo_resolutions).toEqual({});
});

test('해제한 배포가 남아 있어도 현재 복구할 작업 한 건을 찾는다', async () => {
  seed();
  const file = queueFilePath(home);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete data.cleanup_failed['UI-4'];
  const other = data.repo_operations.other;
  other.recovery = {
    classification: 'service',
    disposition: 'wait',
    reason: null,
    code_defect: false,
    prover: null,
    handoff: null
  };
  data.repo_operations.dismissed = {
    ...other,
    attempt_id: 'old',
    dismissed: { at: 10, by: 'user' }
  };
  fs.writeFileSync(file, JSON.stringify(data));
  const f = fixture();

  await f.fail('UI-4');

  expect(f.queue().repo_resolutions.deploy?.active?.item.operation_id).toBe(
    'other'
  );
  expect(f.calls[0]).toContain('BDUI_FORCE_CALLER=conversation');
});

/**
 * UI-4가 배포 `other`에서 종단에 이른 뒤, 사람이 정리를 다시 돌려 새 배포
 * `again`에서 또 멈춘 큐. 대상 커밋이 달라 `retry_of`로 이어지지 않는다.
 *
 * @param {(data: any) => void} [change]
 */
function seedStoppedAgain(change = () => {}) {
  seed();
  const file = queueFilePath(home);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.repo_operations.again = {
    ...operation('again', ['UI-4']),
    target_sha: 'd'.repeat(40)
  };
  data.cleanup_failed['UI-4'] = {
    step: 'repo_operations',
    reason: 'relay_exhausted',
    at: 30,
    log_path: path.join(home, 'again.log'),
    deploy_operation_id: 'again'
  };
  data.completion_intents = {
    'UI-4': {
      target_base: 'main',
      phase: 'needs_human',
      subject: {
        role: 'root',
        bead_id: 'UI-4',
        pr_url: 'https://github.com/o/r/pull/4',
        head_sha: 'e'.repeat(40),
        base_sha: 'a'.repeat(40),
        merged_sha: '1'.repeat(40)
      },
      active_op: null,
      hold: null,
      terminal_reason: {
        reason: 'cleanup_failed:script_failed',
        stage: 'repo_operations',
        failure_key: null,
        evidence: null,
        log_path: path.join(home, 'other.log'),
        op_id: 'other',
        comment_at: 20,
        at: 20
      }
    }
  };
  change(data);
  fs.writeFileSync(file, JSON.stringify(data));
}

/** UI-4의 대상 작업을 서버가 읽은 큐에서 찾는다. */
function targetOfStoppedAgain() {
  return (
    resolutionItem(
      createQueueStore().snapshot(home),
      home,
      'UI-4',
      'repo_operations'
    )?.operation_id ?? null
  );
}

test('종단 뒤에 다시 멈춘 정리는 새 배포를 대상으로 삼는다', () => {
  seedStoppedAgain();

  const target = targetOfStoppedAgain();

  expect(target).toBe('again');
});

test.each(
  /** @type {[string, (data: any) => void][]} */ ([
    ['종단보다 먼저 멈춤', (data) => (data.cleanup_failed['UI-4'].at = 10)],
    ['종단과 같은 시각', (data) => (data.cleanup_failed['UI-4'].at = 20)],
    [
      '정리 시각을 읽을 수 없음',
      (data) => delete data.cleanup_failed['UI-4'].at
    ],
    [
      '종단 시각을 읽을 수 없음',
      (data) => delete data.completion_intents['UI-4'].terminal_reason.at
    ],
    [
      '두 작업 번호를 함께 가짐',
      (data) => (data.cleanup_failed['UI-4'].verify_operation_id = 'verify')
    ],
    [
      '새 작업이 이미 대체됨',
      (data) => (data.repo_operations.again.superseded_by = 'other')
    ],
    [
      '새 작업이 성공함',
      (data) => (data.repo_operations.again.state = 'succeeded')
    ],
    [
      '새 작업의 머지 커밋이 다름',
      (data) =>
        (data.repo_operations.again.subjects[0].merged_sha = '9'.repeat(40))
    ],
    [
      '새 작업을 취소하는 중',
      (data) =>
        (data.repo_operations.again.cancel_request = {
          at: 31,
          pid: 1,
          started_at: 1
        })
    ],
    [
      '새 작업의 실행이 보류됨',
      (data) =>
        Object.assign(data.repo_operations.again, {
          state: 'running',
          execution_hold: 'deployment_unconfirmed'
        })
    ]
  ])
)('다시 멈춘 정리의 대상을 확정하지 않는다 (%s)', (_name, change) => {
  seedStoppedAgain(change);

  const target = targetOfStoppedAgain();

  expect(target).toBeNull();
});

test('정리 기록이 종단과 같은 배포를 가리키면 그 배포를 대상으로 삼는다', () => {
  seedStoppedAgain((data) => {
    data.cleanup_failed['UI-4'].at = 10;
    data.cleanup_failed['UI-4'].deploy_operation_id = 'other';
  });

  const target = targetOfStoppedAgain();

  expect(target).toBe('other');
});

test('다시 멈춘 정리를 누르면 새 실패의 사유와 로그로 창을 연다', async () => {
  seedStoppedAgain();
  const f = fixture();

  await f.session.resolve({
    workspace: home,
    repo: home,
    bead_id: 'UI-4',
    failure:
      /** @type {import('./resolve-session.js').ResolveFailureContext} */ (
        resolveFailureContext(f.queue(), 'UI-4', null, home)
      )
  });

  expect(f.queue().repo_resolutions.deploy?.active?.item.operation_id).toBe(
    'again'
  );
  const situation = f.calls[0]
    .join(' ')
    .split('\n')
    .find((line) => line.includes('원인 코드'));
  expect(situation).toContain('원인 코드 relay_exhausted');
  expect(situation).toContain(path.join(home, 'again.log'));
});

test('자동 해소도 다시 멈춘 정리를 새 배포로 연다', async () => {
  seedStoppedAgain();
  const f = fixture();

  await f.automatic.launchForBead({
    workspace: home,
    repo: home,
    bead_id: 'UI-4',
    cleanup_at: 30
  });

  expect(f.queue().repo_resolutions.deploy?.active?.item.operation_id).toBe(
    'again'
  );
});

test('같은 행의 문의 창을 해소 창으로 찾거나 덮어쓰지 않는다', async () => {
  seed();
  const f = fixture();
  f.store.recordInteractiveSession(home, {
    bead_id: 'UI-1',
    kind: 'inquiry',
    provider: 'claude',
    pane_id: '%20',
    tmux_session: 'test',
    tmux_window: 'inquiry',
    launched_at: 1,
    state: 'live'
  });

  const result = await f.session.resolve({
    workspace: home,
    bead_id: 'UI-1',
    failure:
      /** @type {import('./resolve-session.js').ResolveFailureContext} */ (
        resolveFailureContext(f.queue(), 'UI-1', null, home)
      )
  });

  expect(f.finds).toHaveLength(0);
  expect(f.calls).toHaveLength(0);
  expect(result.launched).toBe(false);
  expect(f.queue().interactive_sessions['UI-1:inquiry'].pane_id).toBe('%20');
  expect(f.queue().repo_resolutions.deploy?.pending).toHaveLength(1);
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

test.each(['failure-first', 'success-first'])(
  '세 이슈의 배포 대화를 공유하고 포함된 둘만 정리한다 (%s)',
  async (order) => {
    seed();
    const f = fixture();
    await f.fail('UI-1');
    await f.fail('UI-3');
    const file = queueFilePath(home);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.manual_deploy_requests = [
      {
        repo_id: home,
        request_id: 'later',
        operation_id: 'manual-later',
        placement: 'normal',
        order: 9,
        requested_at: 15,
        execution_id: 'success'
      }
    ];
    if (order === 'success-first') {
      Object.assign(data.repo_operations.delivery, {
        state: 'running',
        started_at: 1,
        failure: null
      });
    }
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
    const coordinator = createRepoOperationCoordinator({
      workspace: home,
      repo: home,
      store: next.store,
      locks: createLockManager(),
      policySupported: () => false,
      gitRun: async (args) => ({
        code:
          args[0] === 'merge-base' &&
          args[1] === '--is-ancestor' &&
          ['1'.repeat(40), '2'.repeat(40)].includes(args[2]) &&
          args[3] === 'e'.repeat(40)
            ? 0
            : 1,
        stdout: '',
        stderr: ''
      }),
      runner: /** @type {any} */ ({
        readLaunchMarker: () => null,
        readMarker: () => ({
          exit_code: 1,
          signal: null,
          started_at: 1,
          finished_at: 10
        })
      }),
      transition: /** @type {any} */ ({ reclaim: () => {} })
    });

    await coordinator.reconcile(home);
    await coordinator.reconcile(home);

    const claims = ['UI-1', 'UI-2', 'UI-3', 'UI-2'].map(
      (id) => next.store.claimCoverageResume(home, 'delivery', id).ok
    );

    expect(f.calls).toHaveLength(1);
    expect(claims).toEqual([true, true, false, false]);
    expect(next.queue().cleanup_failed['UI-3']).toBeTruthy();
    expect(next.queue().repo_operations.delivery.state).toBe('failed');
    expect(next.queue().repo_operations.delivery.superseded_by).toBeNull();
    expect(
      Object.keys(next.queue().repo_operations.delivery.subject_coverage || {})
    ).toEqual(['UI-1', 'UI-2']);
    expect(
      next.store.resolveOpening(
        home,
        String(next.queue().interactive_sessions['UI-1:resolve'].session_id)
      )
    ).toBeNull();
  }
);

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
    const events = f.timeline
      .readTimeline(id)
      .filter((event) => event.discord_url);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      incident: id === 'UI-4' ? 'other' : 'delivery',
      session_id: session,
      discord_url: 'https://discord.com/channels/1/2',
      at: expect.any(Number)
    });
  }
});

test('배포 한 건이 막은 이슈마다 남은 실패를 한 행씩 싣는다', () => {
  seed();
  const queue = JSON.parse(fs.readFileSync(queueFilePath(home), 'utf8'));

  const block = remainingDeployBlock(queue, home, 'repo-op:manual', 'manual');

  expect(
    block
      .split('\n')
      .filter((line) => !line.startsWith('  '))
      .map((line) => line.split(' · ')[0])
  ).toEqual(['남은 배포 실패: 4건', '- UI-4', '- UI-3', '- UI-2', '- UI-1']);
});

test('다른 저장소의 배포 실패를 남은 실패로 세지 않는다', () => {
  const repo_operations = {
    open: operation('open', ['UI-1']),
    foreign: { ...operation('foreign', ['UI-2']), repo_id: '/other/repo' }
  };

  const block = remainingDeployBlock({ repo_operations }, home, 'UI-1', 'open');

  expect(block).toBe('');
});

test.each([['open'], [null]])(
  '개설한 이슈의 끊긴 이전 배포를 자기 대상과 로그로 따로 센다 (개설 작업 %s)',
  (operation_id) => {
    const older = {
      ...operation('older', ['UI-1']),
      target_sha: 'd'.repeat(40),
      finished_at: 10,
      pr_skips: { 'UI-1': { stage: 'deploy' } }
    };
    const open = { ...operation('open', ['UI-1']), finished_at: 20 };

    const lines = remainingDeployBlock(
      { repo_operations: { older, open } },
      home,
      'UI-1',
      operation_id
    ).split('\n');

    expect(lines.slice(0, 2)).toEqual([
      '남은 배포 실패: 1건',
      '- UI-1 · 대상 ddddddd · 수정 이슈 없음 · 자동 수리 가능 · 건너뜀'
    ]);
    expect(lines.slice(2).map((line) => line.split(' ').at(-1))).toEqual([
      path.join(home, 'older.log')
    ]);
  }
);

test('요약 없는 재시도의 상세 원인이 다르면 지문이 같아도 따로 싣는다', () => {
  const failure = { code: 'script_failed', fingerprint: 'same' };
  const first = {
    ...operation('first', ['UI-1']),
    failure: { ...failure, detail: 'log missing' },
    superseded_by: 'second'
  };
  const second = {
    ...operation('second', ['UI-1']),
    failure: { ...failure, detail: 'log unreadable' },
    retry_of: 'first'
  };

  const lines = remainingDeployBlock(
    { repo_operations: { first, second } },
    home,
    'UI-other',
    null
  ).split('\n');

  expect(lines.slice(2).map((line) => line.split(' ').at(-1))).toEqual([
    path.join(home, 'first.log'),
    path.join(home, 'second.log')
  ]);
});

test.each([
  ['deploy', '수정 이슈 UI-fix · 수정 대기 exhausted · 자동 수리 소진'],
  ['verify', '수정 이슈 없음 · 자동 수리 가능']
])('수동 배포 행에는 배포의 수정 대기만 쓴다 (%s)', (kind, expected) => {
  const run = operation('run', ['manual']);
  const wait = {
    bead_id: 'UI-fix',
    state: 'exhausted',
    rerun_operation_id: 'run',
    failure_repo: home,
    failure_identity: operationIncidentFingerprint(home, run)
  };
  const queue = {
    repo_operations: { run, origin: operation('origin', ['manual'], kind) },
    fix_waits: { 'repo-op:origin': wait }
  };

  const line = remainingDeployBlock(queue, home, 'repo-op:origin', 'origin')
    .split('\n')
    .find((text) => text.startsWith('- repo-op:run '));

  expect(line).toBe(`- repo-op:run · 대상 bbbbbbb · ${expected}`);
});
