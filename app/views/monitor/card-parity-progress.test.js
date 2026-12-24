/** @vitest-environment node */
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { createActionFeedback } from '../../data/action-feedback.js';
import {
  HOUR,
  NOW,
  WS,
  __refreshWorkerAccountCatalogForTest,
  __resetWorkerQueueForTest,
  __setWorkerAccountCatalogForTest,
  cardsByBead,
  drawBothTabs,
  fixture,
  getWorkerRuntime,
  monitorTransport,
  rawQueue,
  row,
  teardown,
  tmp_root,
  workerRepoId,
  workerTransport
} from './card-parity-fixture.js';

test('links the observed return to the same card and result in both tabs', async () => {
  const { worker, monitor, queueStore, pipelineStore } = await drawBothTabs();
  const resources = {
    at_ms: NOW,
    cores: 8,
    bytes: 2 ** 30,
    mode: 'auto',
    idle_pct: null,
    granted: 0,
    target: 6,
    issues: { cpu: null, rss: null },
    shared: { cpu: null, rss: null },
    verification_runs: [],
    rows: {
      'R-1': {
        cpu: null,
        rss: null,
        valid: false,
        history: [],
        queue_check: {
          kind: 'test',
          phase: 'return',
          at_ms: NOW,
          since_ms: NOW - 3000,
          reused: true,
          handed_off: true
        }
      }
    }
  };

  const queue = queueStore.get();
  if (!queue) {
    throw new Error('missing worker queue');
  }
  const snapshot = { ...queue, resources };
  queueStore.set(snapshot);
  pipelineStore.set(
    [{ ...pipelineStore.get()?.[0], resources }],
    pipelineStore.getWorkspacesState()
  );

  for (const view of [worker, monitor]) {
    const panel = view.querySelector('details.verification-panel');
    const card = cardsByBead(view).get('R-1');
    expect(panel?.textContent).toMatch(
      /구현 복귀 대기.*동일 입력 결과 재사용/s
    );
    expect(card?.querySelector('.resource-progress')?.textContent).toMatch(
      /구현 복귀 대기.*동일 입력 결과 재사용/s
    );
    panel?.querySelector('summary')?.click();
    panel?.querySelector('button')?.click();
    expect(document.activeElement).toBe(card);
  }
});

test.each([
  [undefined, '설치 준비 중'],
  [
    { state: 'waiting', reason: 'repo_limit' },
    '설치 대기 · 저장소 검증 한도에 도달'
  ],
  [{ state: 'running' }, '의존성 설치 중']
])(
  'async feedback projects the same installation observed as %j beside the waiting row in both tabs',
  async (install, detail) => {
    const launch_feedback = {
      'Q-1': {
        feedback_id: 'one',
        operation: 'start',
        stage: 'install',
        install
      }
    };

    const { worker, monitor } = await drawBothTabs(undefined, {
      launch_feedback
    });

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get('Q-1');
      expect(card?.querySelector('[role="status"]')?.textContent?.trim()).toBe(
        detail
      );
      expect(card?.textContent).not.toContain('실행 성공');
    }
  }
);

test.each(['claude', 'codex', 'agy'])(
  'projects the same unconfirmed %s hub continuation in both tabs',
  async (runner) => {
    const source = 'source@example.com';
    const alternate = 'alternate@example.com';
    __setWorkerAccountCatalogForTest({
      listClaude: async () => ({
        ok: true,
        accounts: [source, alternate].map((email) => ({
          email,
          status: 'ok',
          windows: [{ key: '5h', pct: 20 }]
        }))
      })
    });
    teardown.push(__resetWorkerQueueForTest);
    await __refreshWorkerAccountCatalogForTest();
    const raw = rawQueue();
    const attempt_id = 'att-r1';
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...raw.attempts,
        [attempt_id]: {
          ...raw.attempts[attempt_id],
          runner,
          transport: 'hub',
          hub_phase: 'live',
          exec: 'worker',
          claude_account: source,
          result_unconfirmed_since: NOW - 1000,
          interactive: { pane_id: 'w1:p7' }
        }
      }
    });

    const buttons = [worker, monitor].map((mount) =>
      cardsByBead(mount)
        .get('R-1')
        ?.querySelector('button.rtile__handoff')
        ?.getAttribute('data-attempt-id')
    );

    expect(buttons).toEqual(
      runner === 'claude' ? [attempt_id, attempt_id] : [undefined, undefined]
    );
  }
);

test('withholds the resume promise until Codex review evidence has been checked', async () => {
  const { attempts } = rawQueue();
  const wait = {
    ...attempts['att-b1'],
    runner: 'codex',
    log_path: path.resolve('package.json'),
    provider_agy_review_checked: false,
    retry: null,
    finished_at: NOW,
    cause: 'session_recovery_wait',
    cause_detail: { recovery: { reason: 'provider' } }
  };

  const { worker, monitor } = await drawBothTabs(
    undefined,
    {
      auto_advance: true,
      attempts: { ...attempts, 'att-b1': wait }
    },
    undefined,
    ['B-1']
  );

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get('B-1');
    expect(card?.querySelector('.wait-verdict summary')?.textContent).toContain(
      '공급자 대기'
    );
    expect(card?.textContent).not.toMatch(
      /자동으로 이어|자동 재개 대기|재개 예정/
    );
  }
});

test('distinguishes scheduled provider recovery from a human decision on both tabs', async () => {
  const { attempts } = rawQueue();
  const wait = {
    ...attempts['att-b1'],
    retry: null,
    finished_at: NOW,
    cause: 'session_recovery_wait',
    cause_detail: {
      summary: '대기 · recovery:provider',
      recovery: { reason: 'provider', disposition: 'wait' }
    }
  };

  const { worker, monitor } = await drawBothTabs(
    undefined,
    {
      auto_advance: true,
      attempts: { ...attempts, 'att-b1': wait }
    },
    undefined,
    ['B-1']
  );

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get('B-1');
    expect(card?.querySelector('.wait-verdict summary')?.textContent).toContain(
      '자동 재개 대기'
    );
    expect(card?.querySelector('.wait-reason__times')?.textContent).toMatch(
      /재개 예정 .*\d\d:\d\d.*1\/2/
    );
    expect(card?.textContent).not.toMatch(/확인 필요|recovery:provider/);
  }
});

test.each(['terminal_no_result_usage_limit', 'completed'])(
  'preserves the current blocker alongside child switch history (%s)',
  async (outcome) => {
    const origin = {
      attempt: 'wait',
      class: 'codex_account_switch',
      unit: 'unit-01',
      origin_dispatch: 'first',
      failed_call: 'first'
    };
    const notes = [
      'impl_retry_reservation invalid',
      'impl_retry_reservation ' +
        JSON.stringify({
          ...origin,
          error_code: 'usage_limit',
          account: { number: 1, tried: [3] }
        }),
      'impl_retry_result ' +
        JSON.stringify({
          ...origin,
          retry_call: 'second',
          outcome
        }),
      'impl_retry_result ' +
        JSON.stringify({
          ...origin,
          attempt: 'old',
          retry_call: 'third',
          outcome: 'private'
        })
    ].join('\n');
    fixture.extra_rows = [row('Q-99', { notes, status: 'in_progress' })];
    const wait = {
      ...rawQueue().attempts['att-b1'],
      attempt_id: 'wait',
      bead_id: 'Q-99',
      retry: null,
      cause: 'session_recovery_wait',
      cause_detail: {
        summary: '모델 연결 복구 대기',
        recovery: { reason: 'provider' }
      },
      delegation_sessions: ['first', 'second'].map((launch_id) => ({
        launch_id,
        provider: 'codex',
        role: 'implementation',
        status: 'failed'
      }))
    };

    const { worker, monitor } = await drawBothTabs(
      undefined,
      {
        attempts: { wait }
      },
      undefined,
      ['Q-99']
    );

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get('Q-99');
      expect(card?.textContent).toContain('Codex 계정 전환 · 3번 → 1번');
      expect(card?.textContent).toContain('모델 연결 복구 대기');
      if (outcome === 'terminal_no_result_usage_limit') {
        expect(card?.textContent).toContain('전환 후 실행 결과 미확인');
      } else {
        expect(card?.textContent).not.toContain('실행 결과 미확인');
      }
      expect(card?.textContent).not.toMatch(
        /private|자동 재개 대기|사용 가능한 계정 없음/
      );
    }
  }
);

test('shows the confirmed Worker account switch by number without exposing account keys', async () => {
  const from = 'old-private';
  const to = 'new-private';
  __setWorkerAccountCatalogForTest({
    listClaude: async () => ({ ok: true, accounts: [] }),
    listCodex: async () => ({
      ok: true,
      accounts: [from, to].map((key, index) => ({
        key,
        number: index + 1,
        status: 'ok'
      }))
    })
  });
  teardown.push(__resetWorkerQueueForTest);
  await __refreshWorkerAccountCatalogForTest();
  const { attempts } = rawQueue();

  const { worker, monitor } = await drawBothTabs(undefined, {
    attempts: {
      ...attempts,
      'att-r1': {
        ...attempts['att-r1'],
        runner: 'codex',
        auto_resume_kind: 'account_switch',
        account_switched_from: from,
        codex_account: to
      }
    }
  });

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get('R-1');
    expect(card?.textContent).toContain('Codex 계정 전환 · 1번 → 2번');
    expect(card?.textContent).not.toContain('private');
  }
});

test('identifies an automatic provider continuation separately from a switch in both tabs', async () => {
  const { attempts } = rawQueue();
  const resumed = { ...attempts['att-r1'], auto_resume_kind: 'provider_wait' };

  const { worker, monitor } = await drawBothTabs(undefined, {
    attempts: { ...attempts, 'att-r1': resumed }
  });

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get('R-1');
    expect(card?.textContent).toContain('공급자 대기 후 자동 재개');
    expect(card?.textContent).not.toContain('계정 전환');
  }
});

test('shows active verification repair with its original failure in both tabs', async () => {
  const { attempts } = rawQueue();
  const repair = { ...attempts['att-s1'], verify_repair: true, pr_url: 'pr' };
  const hold = { operation_id: 'op', summary: 'pytest failed: guard, install' };

  const { worker, monitor } = await drawBothTabs(undefined, {
    attempts: { ...attempts, 'att-s1': repair },
    verify_repairs: {
      pr: { bead_id: 'S-1', reservation: { attempt_id: 'att-s1', hold } }
    }
  });

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get('S-1');
    expect(card?.querySelector('.rtile__hd-main')?.textContent).toContain(
      '검증 복구 중'
    );
    expect(card?.textContent).not.toContain('충돌 해소');
    expect(card?.textContent).toContain(hold.summary);
  }
});

describe('card parity between the Worker and Monitor tabs (UI-f2sy §10)', () => {
  test('keeps direct merge progress visible on both tabs between activity updates', async () => {
    const direct = {
      bead_id: 'W-1',
      pr_number: 11,
      pr_url: 'https://github.com/example/repo/pull/11',
      target_base: 'main',
      head_sha: '1'.repeat(40)
    };

    const { worker, monitor } = await drawBothTabs(undefined, {
      merge_queue: [
        { bead_id: 'W-1', authority: { id: 'm1', source: 'manual', direct } }
      ],
      direct_merges: {
        'W-1': {
          ...direct,
          state: 'calling',
          request_id: 'm1',
          merge_sha: null
        }
      }
    });

    for (const mount of [worker, monitor]) {
      const card = cardsByBead(mount).get('W-1');
      expect(
        card?.querySelector('.worker-mini__badge--activity')?.textContent
      ).toContain('머지 진행 중');
    }
  });

  test('draws the same six-step merge track on a queued PR in both tabs', async () => {
    getWorkerRuntime().activityStore.beginStage(
      WS,
      'W-1',
      'review_receipt',
      'final'
    );
    const { worker, monitor } = await drawBothTabs(undefined, {
      merge_queue: [
        {
          bead_id: 'W-1',
          authority: { source: 'manual', target_base: 'main' }
        }
      ]
    });

    const tracks = [worker, monitor].map((mount) =>
      cardsByBead(mount)
        .get('W-1')
        ?.querySelector('.worker-merge-track')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    );

    expect(tracks[0]).toBe(tracks[1]);
    expect(tracks[0]).toContain('5/6 최종 확인 · 진행 중');
  });

  test.each(['ended-attempt', 'older-attempt'])(
    'binds early PR log completion to the displayed attempt (%s)',
    async (id) => {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      const merge_sha = 'b'.repeat(40);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        Response.json({
          ok: true,
          status: 'ended',
          attempt: { id, started_at: NOW - HOUR, offset: 0 }
        })
      );

      const { worker, monitor } = await drawBothTabs(undefined, {
        pr_wait: rawQueue().pr_wait.map(
          (/** @type {Record<string,any>} */ row) =>
            row.bead_id === 'W-1'
              ? { ...row, merge_sha, cleanup_cursor: 'repo_operations' }
              : row
        ),
        repo_operations: {
          ['deploy-ended-' + id]: {
            schema: 1,
            kind: 'deploy',
            state: 'running',
            attempt_id: 'ended-attempt',
            target_sha: merge_sha,
            subjects: [{ bead_id: 'W-1', merged_sha: merge_sha }],
            started_at: NOW - HOUR,
            log_path: path.join(tmp_root, 'ended.log')
          }
        }
      });

      for (const view of [worker, monitor]) {
        const card = cardsByBead(view).get('W-1');
        if (id === 'older-attempt') {
          await vi.waitFor(() =>
            expect(card?.textContent).toContain('조회 지연')
          );
          expect(
            card?.querySelector('.merge-live__indeterminate')
          ).not.toBeNull();
          continue;
        }
        await vi.waitFor(() =>
          expect(card?.querySelector('[role=progressbar]')).toBeNull()
        );
        expect(
          card?.querySelector('.worker-mini__badge')?.textContent
        ).toContain('배포 결과 확인 중');
        expect(card?.textContent).toContain(
          'Worker가 서비스에 반영됐는지 자동으로 확인하고 있습니다.'
        );
        expect(card?.querySelector('.act-dot,.merge-live__stage')).toBeNull();
      }
    }
  );

  test('shows identical live progress and opens the same operation log on both tabs', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const merge_sha = 'a'.repeat(40);
    const started_at = NOW - 180_000;
    const log_path = path.join(tmp_root, 'deploy.log');
    const fetch_log = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const query = new URL(String(input), 'http://localhost').searchParams;
        if (query.get('view') === 'summary') {
          return Response.json({
            ok: true,
            status: 'running',
            attempt: { id: 'attempt-1', started_at, offset: 0 },
            line: 'vite building for production',
            output_at: NOW - 5000,
            step: { name: '번들 생성', index: 2, total: 5 },
            typical_ms: 240_000
          });
        }
        return Response.json({
          ok: true,
          path: log_path,
          running: false,
          attempts: [],
          preamble: []
        });
      });

    const { worker, monitor } = await drawBothTabs(undefined, {
      pr_wait: rawQueue().pr_wait.map(
        (/** @type {Record<string, any>} */ row) =>
          row.bead_id === 'W-1'
            ? { ...row, merge_sha, cleanup_cursor: 'repo_operations' }
            : row
      ),
      repo_operations: {
        'deploy-live': {
          schema: 1,
          kind: 'deploy',
          state: 'running',
          target_sha: merge_sha,
          subjects: [{ bead_id: 'W-1', merged_sha: merge_sha }],
          started_at,
          log_path
        }
      }
    });
    await vi.waitFor(() =>
      expect(worker.querySelector('.merge-live__line')?.textContent).toBe(
        'vite building for production'
      )
    );
    const cards = [worker, monitor].map((mount) =>
      cardsByBead(mount).get('W-1')
    );
    const controls = cards.map(
      (card) =>
        /** @type {HTMLButtonElement} */ (
          card?.querySelector('.merge-live__open')
        )
    );
    controls.forEach((control) => control.click());

    expect(cards[1]?.querySelector('.merge-live')?.textContent).toBe(
      cards[0]?.querySelector('.merge-live')?.textContent
    );
    for (const card of cards) {
      expect(card?.querySelectorAll('[role=progressbar]')).toHaveLength(1);
      expect(
        card?.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')
      ).toBe('40');
    }
    expect(
      fetch_log.mock.calls
        .map(([input]) => new URL(String(input), 'http://localhost'))
        .filter((url) => url.pathname === '/api/repo-ops-log')
        .map((url) => url.searchParams.get('id'))
    ).toEqual(['deploy-live', 'deploy-live', 'deploy-live']);
  });

  test('shows the same live base-change recheck on an unmerged PR in both tabs', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const head_sha = '1'.repeat(40);
    const base_sha = '3'.repeat(40);
    const log_path = path.join(tmp_root, 'verify.log');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        ok: true,
        status: 'running',
        attempt: { id: 'attempt-1', started_at: NOW - 60_000, offset: 0 },
        line: 'vitest run',
        output_at: NOW - 2000,
        step: { name: '테스트', index: 5, total: 5 },
        typical_ms: 180_000
      })
    );
    vi.mocked(workerRepoId).mockReturnValue(WS);
    teardown.push(() => vi.mocked(workerRepoId).mockReset());

    const { worker, monitor } = await drawBothTabs(
      undefined,
      {
        repo_operations: {
          'verify-live': {
            schema: 1,
            kind: 'verify',
            state: 'running',
            repo_id: WS,
            target_base: 'main',
            effective_base_sha: base_sha,
            target_sha: head_sha,
            verify_head_sha: head_sha,
            pr_verifications: {
              'W-1': {
                pr_number: 11,
                pr_url: 'https://github.com/example/repo/pull/11',
                head_sha,
                at: NOW - 60_000,
                reason: 'base_changed',
                base_changed: true
              }
            },
            subjects: [{ bead_id: 'W-1', merged_sha: head_sha }],
            started_at: NOW - 60_000,
            log_path
          }
        }
      },
      undefined,
      [],
      base_sha
    );
    await vi.waitFor(() =>
      expect(worker.querySelector('.merge-live__line')?.textContent).toBe(
        'vitest run'
      )
    );
    const cards = [worker, monitor].map((mount) =>
      cardsByBead(mount).get('W-1')
    );

    expect(
      cards.map((card) =>
        card?.querySelector('.merge-live .merge-step')?.textContent?.trim()
      )
    ).toEqual(['main 변경으로 재검증 중', 'main 변경으로 재검증 중']);
  });

  /**
   * @param {string} code
   * @param {boolean} opted_out
   * @param {Record<string, unknown>} [fields] - What the deployment holds
   * instead of a settled failure.
   */
  function drawStoppedDeploy(code, opted_out, fields = {}) {
    const merge_sha = 'c'.repeat(40);
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(375);
    teardown.push(() => width.mockRestore());
    vi.mocked(workerRepoId).mockReturnValue(WS);
    teardown.push(() => vi.mocked(workerRepoId).mockReset());
    return drawBothTabs(undefined, {
      pr_wait: [
        {
          bead_id: 'W-2',
          added_at: NOW - HOUR,
          merge_sha,
          cleanup_cursor: 'repo_operations'
        }
      ],
      repo_ops_opt_out: { deploy: opted_out },
      cleanup_failed: {
        'W-2': {
          step: 'repo_operations',
          reason: code,
          deploy_operation_id: 'deploy-1',
          at: NOW
        }
      },
      repo_operations: {
        'deploy-1': {
          schema: 1,
          kind: 'deploy',
          state: 'failed',
          repo_id: WS,
          target_base: 'main',
          target_sha: 'd'.repeat(40),
          attempt_id: 'run-1',
          subjects: [{ bead_id: 'W-2', merged_sha: merge_sha }],
          finished_at: NOW,
          failure: { code },
          ...fields
        }
      }
    });
  }

  test.each([
    [
      'has no confirmed end',
      {
        state: 'running',
        exit_code: 124,
        execution_hold: 'deployment_unconfirmed',
        hold_reason: 'timeout_exit_124'
      }
    ],
    ['runs', { state: 'running' }],
    ['waits for its turn', { state: 'queued' }]
  ])(
    'offers no retry that names nothing on both cards while the deployment %s',
    async (_name, fields) => {
      const { worker, monitor } = await drawStoppedDeploy(
        'deployment_unconfirmed',
        false,
        { finished_at: null, failure: null, ...fields }
      );

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('W-2');
        expect(card?.querySelector('.worker-mini__merge')).toBeNull();
        expect(card?.querySelector('[aria-label="강제 조작"]')).not.toBeNull();
      }
    }
  );

  test.each(['condition_wait', 'script_failed'])(
    'retries only the displayed %s deployment from both mobile cards',
    async (code) => {
      const { worker, monitor } = await drawStoppedDeploy(code, false);

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('W-2');
        const button = /** @type {HTMLButtonElement} */ (
          card?.querySelector('.worker-mini__merge')
        );
        expect(
          card?.querySelector('.worker-mini__resolve')?.textContent
        ).toContain('세션에서 이어가기');
        expect(button.textContent?.trim()).toBe('배포 재시도');
        if (code === 'condition_wait') {
          expect(card?.textContent).toContain('배포 조건 대기');
        }
        button.click();
        button.click();
        expect(button.disabled).toBe(true);
        expect(card?.textContent).toContain('배포 재시도 요청 중');
      }

      for (const send of [workerTransport, monitorTransport]) {
        expect(send).toHaveBeenCalledWith('worker-cleanup-retry', {
          bead_id: 'W-2',
          queue_actions: 1,
          expected_revision: 7,
          ...(send === monitorTransport ? { root_dir: WS } : {}),
          deploy_retry: {
            step: 'repo_operations',
            operation_id: 'deploy-1',
            target_base: 'main',
            merge_sha: 'c'.repeat(40),
            target_sha: 'd'.repeat(40)
          }
        });
      }
    }
  );

  test.each([
    ['started', '시작했습니다', '시작했습니다'],
    [
      'failed',
      '실패 · run:cleanup W-2 · branch_cleanup_failed',
      '실패 · run:cleanup W-2 · branch_cleanup_failed'
    ],
    [
      'queued',
      '앞선 작업이 끝나면 실행',
      '앞선 작업이 끝나면 실행 끝내고 지금 진행'
    ]
  ])(
    'shows the same line on both cards for a deployment retry that ended %s',
    async (outcome, line, text) => {
      const { worker, monitor } = await drawStoppedDeploy(
        'condition_wait',
        false
      );
      const feedback = createActionFeedback(
        () => WS,
        () => true
      );
      const reply = feedback.wrap(async () => ({
        retried: outcome !== 'failed',
        force: {
          target: { kind: 'cleanup', bead_id: 'W-2' },
          action: 'run',
          outcome,
          line,
          waiting_for:
            outcome === 'queued'
              ? { operation_id: 'deploy-9', generation: 1 }
              : null
        }
      }));
      workerTransport.mockImplementationOnce(/** @type {any} */ (reply));
      monitorTransport.mockImplementationOnce(/** @type {any} */ (reply));

      for (const view of [worker, monitor]) {
        cardsByBead(view)
          .get('W-2')
          ?.querySelector('button.worker-mini__merge')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }

      await vi.waitFor(() => {
        expect(
          [worker, monitor].map(
            (view) =>
              cardsByBead(view).get('W-2')?.querySelector('.action-feedback')
                ?.textContent
          )
        ).toEqual([text, text]);
      });
      expect(document.querySelector('.toast')).toBeNull();
    }
  );

  test('explains a disabled retry on both opted-out mobile cards', async () => {
    const { worker, monitor } = await drawStoppedDeploy('condition_wait', true);

    for (const mount of [worker, monitor]) {
      const card = cardsByBead(mount).get('W-2');
      expect(
        card?.querySelector('.worker-mini__merge:disabled')?.textContent
      ).toContain('배포 재시도');
      expect(card?.textContent).toContain('배포 제외');
    }
  });

  test.each(
    ['post_merge', 'deploy'].flatMap((stage) =>
      [true, false].map((off) => ({ stage, off }))
    )
  )(
    'scopes a $stage skip to the displayed PR in both tabs (opt out $off)',
    async ({ stage, off }) => {
      const deploy = stage === 'deploy';
      const id = 'W-2';
      const number = 12;
      const head_sha = String(number).repeat(20);
      const base_sha = 'd'.repeat(40);
      const merge_sha = 'c'.repeat(40);
      const pr_url = 'https://github.com/example/repo/pull/' + number;
      const log_path = tmp_root + '/failed.log';
      const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(false);
      vi.mocked(workerRepoId).mockReturnValue(WS);
      teardown.push(() => {
        confirm.mockRestore();
        vi.mocked(workerRepoId).mockReset();
      });
      const { worker, monitor } = await drawBothTabs(
        undefined,
        {
          attempts: {},
          pr_wait: [
            {
              bead_id: id,
              added_at: NOW,
              pr_url,

              merge_sha,
              cleanup_cursor: 'repo_operations',
              cleanup_target_sha: base_sha,
              cleanup_head_sha: head_sha
            }
          ],
          repo_ops_opt_out: { [deploy ? 'deploy' : 'verify']: off },
          cleanup_failed: {
            [id]: {
              step: 'repo_operations',
              reason: 'script_failed',
              log_path,
              ...(deploy ? { deploy_operation_id: 'failed' } : {}),
              at: NOW
            }
          },
          repo_operations: {
            failed: {
              schema: 1,
              kind: deploy ? 'deploy' : 'verify',
              state: 'failed',
              repo_id: WS,
              target_base: 'main',
              target_sha: deploy ? base_sha : merge_sha,
              effective_base_sha: base_sha,
              verify_stage: stage,
              verify_head_shas: [head_sha],

              subjects: [{ bead_id: id, merged_sha: merge_sha }],
              log_path,
              finished_at: NOW,
              failure: { code: 'script_failed', detail: 'script error' }
            }
          }
        },
        undefined,
        [],
        base_sha
      );

      for (const [view, send] of [
        [worker, workerTransport],
        [monitor, monitorTransport]
      ]) {
        const card = cardsByBead(/** @type {HTMLElement} */ (view)).get(id);
        const skip = /** @type {HTMLButtonElement} */ (
          card?.querySelector('.worker-mini__skip')
        );
        expect(skip?.textContent?.trim()).toBe(
          deploy ? '배포 없이 정리' : '검증 없이 정리'
        );
        expect(card?.classList.contains('worker-mini--done')).toBe(false);
        expect(!!card?.querySelector('.worker-mini__merge:enabled')).toBe(!off);
        confirm.mockClear();
        if (!off) {
          confirm.mockReturnValue(false);
          skip.click();
          expect(confirm).toHaveBeenCalledWith(
            expect.stringContaining('#' + number)
          );
          expect(send).not.toHaveBeenCalledWith(
            expect.stringMatching(/^worker-(cleanup|merge)/),
            expect.anything()
          );
          confirm.mockReturnValue(true);
        }
        skip.click();
        expect(confirm).toHaveBeenCalledTimes(off ? 0 : 2);
        expect(send).toHaveBeenCalledWith('worker-cleanup-retry', {
          bead_id: id,
          queue_actions: 1,
          expected_revision: 7,
          ...(view === monitor ? { root_dir: WS } : {}),
          skip_failure: {
            stage,
            operation_id: 'failed',
            bead_id: id,
            head_sha,
            pr_url,
            target_base: 'main',
            base_sha,
            target_sha: base_sha,
            merge_sha: merge_sha
          }
        });
      }
    }
  );

  test('shows the same stopped cleanup and its recorded cause in both tabs', async () => {
    const merge_sha = 'a'.repeat(40);
    const { worker, monitor } = await drawBothTabs(undefined, {
      pr_wait: rawQueue().pr_wait.map(
        (/** @type {Record<string, any>} */ row) =>
          row.bead_id === 'W-2'
            ? { ...row, merge_sha, cleanup_cursor: 'repo_operations' }
            : row
      ),
      cleanup_failed: {
        'W-2': {
          step: 'repo_operations',
          reason: 'script_failed',
          deploy_operation_id: 'deploy-1',
          at: NOW
        }
      },
      repo_operations: {
        'deploy-1': {
          schema: 1,
          kind: 'deploy',
          state: 'failed',
          target_sha: merge_sha,
          subjects: [{ bead_id: 'W-2', merged_sha: merge_sha }],
          failure: { code: 'script_failed', detail: '서비스 재시작 시간 초과' }
        }
      }
    });

    for (const mount of [worker, monitor]) {
      const card = cardsByBead(mount).get('W-2');
      expect(card?.textContent).toContain('정리 멈춤 · 2/5 저장소 작업');
      expect(card?.textContent).toContain(
        '배포 실패 · 서비스 재시작 시간 초과'
      );
      expect(card?.textContent).not.toContain('4/6');
      expect(card?.querySelector('.worker-step')).toBeNull();
    }
  });

  test.each([
    ['runner_stopping', '폐기 중 · 실행 종료 기다리는 중'],
    ['window_closing', '폐기 중 · 세션 창 닫는 중']
  ])(
    'shows the %s discard stage on both running cards',
    async (stage, label) => {
      const { worker, monitor } = await drawBothTabs(undefined, {
        discard_operations: {
          'discard-1': {
            bead_id: 'R-1',
            attempt_id: 'att-r1',
            phase: 'backup_verified',
            receipts: {
              hub_close_wait: {
                stage,
                started_at: NOW,
                deadline_at: NOW + 60_000
              }
            }
          }
        }
      });

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('R-1');
        const receipt = card?.querySelector(
          '.worker-discard-receipt[role="status"]'
        );
        expect(receipt?.textContent).toContain(label);
        expect(
          card?.querySelector('.rtile__discard')?.hasAttribute('disabled')
        ).toBe(true);
      }
    }
  );

  test.each([
    [
      'runner_stopping',
      'hub_close_timeout_runner',
      '폐기 실패 · 1분 안에 실행 종료를 확인하지 못했습니다'
    ],
    [
      'window_closing',
      'hub_close_timeout_window',
      '폐기 실패 · 1분 안에 세션 창 닫힘을 확인하지 못했습니다'
    ]
  ])(
    'offers the same retry for %s timeouts on both running cards',
    async (stage, last_error, label) => {
      const { worker, monitor } = await drawBothTabs(undefined, {
        discard_operations: {
          'discard-1': {
            bead_id: 'R-1',
            attempt_id: 'att-r1',
            phase: 'backup_verified',
            last_error,
            receipts: {
              hub_close_wait: {
                stage,
                started_at: NOW - 60_000,
                deadline_at: NOW
              }
            }
          }
        }
      });

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('R-1');
        const receipt = card?.querySelector(
          '.worker-discard-receipt[role="alert"]'
        );
        const retry = card?.querySelector('.rtile__discard');
        expect(receipt?.textContent).toContain(label);
        expect(retry?.textContent?.trim()).toBe('워커로 이어가기');
        expect(retry?.getAttribute('data-operation-id')).toBe('discard-1');
        expect(retry?.hasAttribute('disabled')).toBe(false);
        expect(retry?.getAttribute('title')).toBe(
          `${label} — 카드에서 같은 폐기를 다시 시도할 수 있습니다`
        );
      }
    }
  );

  test.each([
    ['background_wait_since', '백그라운드 작업 대기 중'],
    ['result_unconfirmed_since', '결과 미확인']
  ])('shows %s on both running cards', async (key, label) => {
    const { attempts } = rawQueue();
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...attempts,
        'att-r1': {
          ...attempts['att-r1'],
          transport: 'hub',
          [key]: NOW - HOUR
        }
      }
    });

    for (const mount of [worker, monitor]) {
      expect(
        mount.querySelector('.rtile[data-bead-id="R-1"] .rtile__activity-text')
          ?.textContent
      ).toBe(label);
    }
  });
});
