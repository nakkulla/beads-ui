/** @vitest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { reviewFixture } from '../../../test/review-selection-fixture.js';
import {
  HOUR,
  NOW,
  SHARED_BEADS,
  WS,
  __refreshWorkerAccountCatalogForTest,
  __resetWorkerQueueForTest,
  __setWorkerAccountCatalogForTest,
  cardsByBead,
  drawBothTabs,
  drawDirectDeploy,
  fixture,
  getWorkerRuntime,
  hubAttemptDirectory,
  makeAttempt,
  monitorTransport,
  overTheWire,
  partsByBead,
  partsOf,
  rawQueue,
  readBeadTimeline,
  row,
  teardown,
  tmp_root,
  workerRepoId,
  workerRepoOperationCoordinator,
  workerTransport,
  writeHubRecord
} from './card-parity-fixture.js';

test('keeps four specific overlaps visible and folds fifteen broad peers on both boards', async () => {
  const peers = Array.from({ length: 19 }, (_, i) => 'Peer-' + i);
  const { worker, monitor, queueStore, pipelineStore } = await drawBothTabs(
    undefined,
    {
      queue: ['Q-1', ...peers].map((bead_id) => ({ bead_id, added_at: NOW }))
    }
  );
  const bead_scope = {
    'Q-1': { scope: ['tests/', 'generated/', 'src/'], artifacts: [] },
    ...Object.fromEntries(
      peers.map((id, i) => [
        id,
        {
          artifacts: [],
          scope: [
            'tests/' + id + '.js',
            ...(i >= 13 && i < 15 ? ['generated/' + id] : []),
            ...(i >= 15 ? ['src/' + id + '.js'] : [])
          ]
        }
      ])
    )
  };

  queueStore.set(overTheWire({ ...queueStore.get(), bead_scope }));
  pipelineStore.set(
    [{ ...pipelineStore.get()?.[0], bead_scope }],
    pipelineStore.getWorkspacesState()
  );

  for (const tab of [worker, monitor]) {
    const card = cardsByBead(tab).get('Q-1');
    expect(
      card?.querySelectorAll('.worker-deps--secondary > .worker-dep--overlap')
    ).toHaveLength(4);
    expect(
      card?.querySelector('.worker-overlap-toggle')?.textContent
    ).toContain('넓은 범위 15건');
    expect(
      card?.querySelectorAll('[hidden] .worker-dep--overlap')
    ).toHaveLength(15);
  }
});

test('shows the same current review choice on both boards', async () => {
  const { metadata } = reviewFixture();
  fixture.extra_rows = [
    row('Q-9', { metadata: { ...metadata, route: 'quick_fix' } })
  ];

  const { worker, monitor } = await drawBothTabs(undefined, {
    queue: [...rawQueue().queue, { bead_id: 'Q-9', added_at: NOW }]
  });

  for (const tab of [worker, monitor]) {
    expect(
      cardsByBead(tab)
        .get('Q-9')
        ?.querySelector('[data-review-selection]')
        ?.textContent?.trim()
    ).toBe('구현 리뷰 선택 · Opus · high');
  }
});

test('shows the recorded controller request in both running cards', async () => {
  const attempts = rawQueue().attempts;
  const difficulty = {
    source: 'auto',
    controller: {
      status: 'ready',
      selection: { model: 'astra', effort: 'high' }
    }
  };

  const { worker, monitor } = await drawBothTabs(undefined, {
    attempts: { ...attempts, 'att-r1': { ...attempts['att-r1'], difficulty } }
  });

  for (const tab of [worker, monitor]) {
    expect(
      cardsByBead(tab)
        .get('R-1')
        ?.querySelector('[data-difficulty="assignment"]')
        ?.textContent?.trim()
    ).toBe('총괄 Astra · high 요청');
  }
});

test('shows verification follow-ups on both tabs', async () => {
  const registry = await import('../../../server/registry-watcher.js');
  const workspaces = vi
    .spyOn(registry, 'getAvailableWorkspaces')
    .mockReturnValue([
      {
        path: WS,
        database: path.join(WS, '.beads'),
        pid: 1,
        version: 'dynamic'
      }
    ]);
  teardown.push(() => workspaces.mockRestore());
  fixture.extra_rows = [
    row('W-9', { metadata: { route: 'quick_fix', worker_created_from: 'W-7' } })
  ];

  const { worker, monitor } = await drawBothTabs(undefined, {
    merge_shelved: {},
    queue: [...rawQueue().queue, { bead_id: 'W-9', added_at: NOW }],
    completion_intents: {
      'W-7': {
        phase: 'waiting_followup',
        subject: { role: 'root', bead_id: 'W-7' },
        auto_resolution: {
          class: 'base_red_followup',
          origin_reason: 'script_failed'
        },
        followup_wait: {
          stage: 'waiting',
          links: ['W-9', 'Q-1', 'missing-9'],
          deadline_at: NOW + HOUR
        }
      }
    }
  });

  for (const tab of [worker, monitor]) {
    const card = cardsByBead(tab).get('W-7');
    const chips =
      card?.querySelectorAll('.worker-mini__reason-line .worker-dep') || [];
    expect(
      Array.from(chips, (chip) => [
        chip.textContent?.trim(),
        chip.tagName,
        chip.getAttribute('data-dep-id'),
        chip.getAttribute('data-root-dir')
      ])
    ).toEqual([
      ['워커 자동 생성 W-9', 'BUTTON', 'W-9', WS],
      ['후속 Q-1', 'BUTTON', 'Q-1', WS],
      ['후속 missing-9', 'SPAN', null, null]
    ]);
  }
});

test('Worker와 모니터가 같은 시작 대기 줄과 지금 시작 버튼을 그린다', async () => {
  const admission = {
    'Q-1': { reason: 'cpu_wait', at: NOW - 720000, deadline_at: NOW + 480000 }
  };

  const { worker, monitor } = await drawBothTabs(undefined, { admission });

  for (const tab of [worker, monitor]) {
    const card = cardsByBead(tab).get('Q-1');
    expect(card?.textContent).toContain(
      'CPU 여유 부족으로 시작 대기 12분 · CPU 대기 해제까지 최대 8분'
    );
    expect(
      card?.querySelector('[data-action="queue-start-now"]')?.textContent
    ).toContain('지금 시작');
    expect(card?.textContent).not.toContain('cpu_wait');
  }
});

test('자동 진행이 꺼진 저장소의 대기 행에 두 탭이 같은 지금 시작 버튼을 그린다 (UI-jkn9)', async () => {
  const { worker, monitor } = await drawBothTabs(undefined, {
    auto_advance: false
  });

  const buttons = [worker, monitor].map((tab) => {
    const button = cardsByBead(tab)
      .get('Q-1')
      ?.querySelector('[data-action="queue-start-now"]');
    return [button?.textContent?.trim(), button?.getAttribute('title')];
  });

  expect(buttons).toEqual([
    ['지금 시작', '자동 진행은 꺼 둔 채 이 항목만 지금 실행합니다'],
    ['지금 시작', '자동 진행은 꺼 둔 채 이 항목만 지금 실행합니다']
  ]);
});

/** @param {boolean} [restore] */
async function drawDeploymentQueue(restore = false) {
  const { deploymentFixture } =
    await import('../../../server/worker/deploy-exclusion-fixture.js');
  const env = await deploymentFixture(WS);
  if (restore) {
    await env.coordinator.excludeDeploy('cancel', env.requestFor('b'));
    await env.coordinator.excludeDeploy('skip-deploy', env.requestFor('a'));
  }
  const current = restore ? env.open() : env;
  vi.mocked(workerRepoId).mockReturnValue(WS);
  vi.mocked(workerRepoOperationCoordinator).mockReturnValue(
    current.coordinator
  );
  teardown.push(() => {
    vi.mocked(workerRepoId).mockReset();
    vi.mocked(workerRepoOperationCoordinator).mockReset();
    vi.unstubAllGlobals();
  });
  const queue = current.snapshot();
  const key = 'repo-op:' + env.ids.a;
  fixture.extra_rows = ['Demo-a', 'Demo-b', 'Demo-c'].map((id) =>
    row(id, { status: 'resolved' })
  );
  const views = await drawBothTabs(
    undefined,
    {
      attempts: queue.attempts,
      queue: queue.queue,
      revision: queue.revision,
      repo_operations: queue.repo_operations,
      interactive_sessions: {
        [key + ':resolve']: {
          bead_id: key,
          kind: 'resolve',
          state: 'live',
          settled_at: null,
          launched_at: NOW - HOUR,
          tmux_session: 'inquiry',
          tmux_window: 'deploy',
          conversation: { early_diagnosis: true }
        }
      }
    },
    undefined,
    ['Demo-a', 'Demo-b']
  );
  return { ...views, queue, env };
}

test.each([true, false])(
  'restores confirmed deployment exclusions without a live result in either tab (mobile=%s)',
  async (mobile) => {
    vi.stubGlobal('matchMedia', () => ({
      matches: mobile,
      addEventListener() {},
      removeEventListener() {}
    }));

    const { worker, monitor } = await drawDeploymentQueue(true);

    for (const mount of [worker, monitor]) {
      const cards = cardsByBead(mount);
      for (const [id, label] of [
        ['Demo-a', '배포 생략 접수 · 정리 진행 중'],
        ['Demo-b', '배포 대기를 취소했습니다']
      ]) {
        const card = cards.get(id);
        expect(card?.textContent).toContain(label);
        expect(card?.textContent).not.toContain('배포 결과 확인 중');
        expect(
          card?.querySelector('.merge-live, [data-deploy-action]')
        ).toBeNull();
      }
      expect(
        cards.get('Demo-c')?.querySelector('[data-deploy-action]')
      ).toBeTruthy();
    }
  }
);

test('discards a deployment confirmation after a newer queue revision arrives', async () => {
  const { worker, queueStore, queue } = await drawDeploymentQueue();
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const button = /** @type {HTMLButtonElement} */ (
    cardsByBead(worker).get('Demo-b')?.querySelector('[data-deploy-action]')
  );
  button.click();
  const confirm = /** @type {HTMLButtonElement} */ (
    document.querySelector('.deploy-exclusion .op-btn--warn')
  );

  queueStore.set(
    overTheWire({ ...queueStore.get(), revision: queue.revision + 1 })
  );
  confirm.click();

  expect(request).not.toHaveBeenCalled();
  expect(document.querySelector('.deploy-exclusion')).toBeNull();
});

test('uses the selected repository for a duplicate deployment card and only reads after a lost response', async () => {
  const { monitor, pipelineStore, env } = await drawDeploymentQueue();
  const other = path.join(tmp_root, 'repo-b');
  const original = pipelineStore.get()?.[0];
  const twin = overTheWire(original);
  twin.root_dir = other;
  twin.name = 'repo-b';
  for (const card of Object.values(
    /** @type {Record<string,any>} */ (twin.deploy_cards)
  )) {
    card.target.root_dir = other;
  }
  const state = pipelineStore.getWorkspacesState()[0];
  pipelineStore.set(
    [original ?? {}, twin],
    [state, { ...state, root_dir: other }]
  );
  const requests = vi.fn(
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      if (init.method === 'POST') {
        throw new Error('connection closed');
      }
      return Response.json({
        ok: true,
        deploy_cards: { [env.ids.a]: { reason: url, receipt: null } }
      });
    }
  );
  vi.stubGlobal('fetch', requests);
  const cards = Array.from(
    monitor.querySelectorAll('.rtile[data-bead-id="Demo-a"]')
  );
  expect(cards).toHaveLength(2);
  const selected = cards.find(
    (el) => el.getAttribute('data-root-dir') === other
  );
  const button = /** @type {HTMLButtonElement} */ (
    selected?.querySelector('[data-deploy-action]')
  );
  button.click();

  const confirm = /** @type {HTMLButtonElement} */ (
    document.querySelector('.deploy-exclusion .op-btn--warn')
  );
  expect(document.querySelector('.deploy-exclusion')?.textContent).toContain(
    other
  );
  confirm.click();
  confirm.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('적용 여부 미확인')
  );

  expect(requests).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(requests.mock.calls[0][1].body))).toMatchObject({
    root_dir: other,
    bead_id: 'Demo-a',
    operation_id: env.ids.a
  });
  expect(requests.mock.calls[1][0]).toBe(
    '/api/worker/queue?root_dir=' + encodeURIComponent(other)
  );
  expect(requests.mock.calls[1][1].method).toBeUndefined();
});

test('confirms a single deployment from either tab', async () => {
  const { worker, monitor, queue } = await drawDeploymentQueue();
  const post = vi.fn(
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => ({
      ok: url.startsWith('/api/worker/') && init.method === 'POST',
      json: async () => ({ applied: true })
    })
  );
  vi.stubGlobal('fetch', post);

  for (const mount of [worker, monitor]) {
    const cards = cardsByBead(mount);
    expect(cards.get('Demo-a')?.textContent).toContain('이어하기');
    for (const [id, action] of [
      ['Demo-a', 'skip-deploy'],
      ['Demo-b', 'cancel']
    ]) {
      post.mockClear();
      const button = /** @type {HTMLButtonElement} */ (
        cards.get(id)?.querySelector('[data-deploy-action]')
      );
      expect(button?.dataset.deployAction).toBe(action);
      button.click();
      const dialog = /** @type {HTMLDialogElement} */ (
        document.querySelector('.deploy-exclusion')
      );
      expect(dialog.textContent).toContain(id);
      expect(dialog.textContent).toContain(WS);
      dialog.querySelector('button')?.click();
      expect(post).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(button);
      button.click();
      const confirm = /** @type {HTMLButtonElement} */ (
        document.querySelector('.deploy-exclusion .op-btn--warn')
      );
      confirm.click();
      confirm.click();
      await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
      const [url, init] = post.mock.calls[0];
      expect(url).toBe('/api/worker/repo-operations/' + action);
      expect(JSON.parse(String(init.body))).toMatchObject({
        bead_id: id,
        root_dir: WS,
        confirmed: true,
        expected_revision: queue.revision
      });
      await Promise.resolve();
    }
  }
});

test('releases only the confirmed deployment from the matching workspace in both tabs', async () => {
  const { worker, monitor, bead_id } = await drawDirectDeploy(
    'running',
    null,
    'held'
  );
  const confirm = vi.spyOn(globalThis, 'confirm');
  teardown.push(() => confirm.mockRestore());

  for (const view of [worker, monitor]) {
    const send = view === worker ? workerTransport : monitorTransport;
    const button = /** @type {HTMLButtonElement} */ (
      cardsByBead(view)
        .get(bead_id)
        ?.querySelector('button.worker-repo-op__confirm-deployment')
    );
    confirm.mockReturnValueOnce(false).mockReturnValueOnce(true);
    send.mockClear();
    button.click();
    expect(send).not.toHaveBeenCalled();
    button.click();

    expect(send).toHaveBeenCalledExactlyOnceWith(
      'worker-repo-operation-confirm-deployment',
      expect.objectContaining({
        repo_id: WS,
        operation_id: 'deploy-wait',
        attempt_id: 'deploy-attempt',
        target_sha: 'c'.repeat(40),
        confirmed: true,
        ...(view === monitor ? { root_dir: WS } : {})
      })
    );
  }
});

describe('초안과 병합 결정 대기 rows on both tabs (UI-yvny §6)', () => {
  const PR_URL = 'https://github.com/example/repo/pull/';

  /**
   * Draw both tabs with a draft (W-21), a PR waiting for the merge decision
   * whose last merge failed (W-22) and a shelf a person made (W-7), all through
   * the server's own projection.
   *
   * @param {Record<string, any>} [patch]
   */
  async function drawHeldRows(patch = {}) {
    fixture.extra_rows = ['W-21', 'W-22'].map((id) =>
      row(id, { status: 'resolved' })
    );
    for (const number of [21, 22]) {
      getWorkerRuntime().prObservations.record(WS, `W-${number}`, {
        pr: /** @type {any} */ ({
          number,
          url: PR_URL + number,
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: `bead/${number}`,
          head_sha: String(number).repeat(20),
          base_ref: 'main',
          is_draft: number === 21
        }),
        merge_decision:
          number === 22
            ? { pending: true, reason: '배포 창을 먼저 확인' }
            : { pending: false, reason: null }
      });
    }
    return drawBothTabs(undefined, {
      pr_wait: ['W-7', 'W-21', 'W-22'].map((bead_id) => ({
        bead_id,
        added_at: NOW - HOUR
      })),
      merge_shelved: {
        'W-7': { at: NOW - HOUR },
        'W-22': { at: NOW - HOUR, source: 'merge_decision' }
      },
      cleanup_failed: {},
      force_requests: {
        'request-1': {
          request_id: 'request-1',
          bead_id: 'W-22',
          target: { kind: 'pr_wait', bead_id: 'W-22' },
          action: 'merge',
          pin: { pr_number: 22 },
          at: NOW - HOUR,
          state: 'done',
          outcome: 'failed',
          failure: { step: 'merge:pr', reason: 'merge_not_landed' }
        }
      },
      ...patch
    });
  }

  /**
   * @param {HTMLElement} mount
   * @param {string} id
   */
  function wordsOf(mount, id) {
    const card = /** @type {HTMLElement} */ (cardsByBead(mount).get(id));
    return {
      badge: card.querySelector('.worker-mini__badge')?.textContent?.trim(),
      alert: card.querySelector('.worker-mini__badge--alert') !== null,
      lines: Array.from(
        card.querySelectorAll('.worker-mini__reason-line > *'),
        (line) => line.textContent?.trim()
      ),
      foot: Array.from(
        card.querySelectorAll(
          '.worker-mini__merge, .worker-mini__shelve, .worker-mini__defer'
        ),
        (button) => button.textContent?.trim()
      )
    };
  }

  test('draws the same words, lines and buttons for both states', async () => {
    const { worker, monitor } = await drawHeldRows();

    const states = [worker, monitor].map((mount) => [
      wordsOf(mount, 'W-21'),
      wordsOf(mount, 'W-22')
    ]);

    const expected = [
      {
        badge: '초안 PR',
        alert: false,
        lines: ['GitHub에서 초안을 풀면 다시 병합 대상이 됩니다'],
        foot: ['머지', '보관']
      },
      {
        badge: '병합 결정 대기',
        alert: false,
        lines: [
          '사유: 배포 창을 먼저 확인',
          '마지막 병합 실패: 보낸 병합 명령이 반영되지 않았습니다'
        ],
        foot: ['머지', '보관 해제', '⏸ 보류로 전환']
      }
    ];
    expect(states).toEqual([expected, expected]);
    const ids = ['W-21', 'W-22'];
    expect(partsByBead(cardsByBead(monitor), ids)).toEqual(
      partsByBead(cardsByBead(worker), ids)
    );
  });

  test('leaves only the shelf of a person in 보관 N and in its count', async () => {
    const { worker, monitor } = await drawHeldRows();

    const shelves = [worker, monitor].map((mount) => ({
      ids: Array.from(
        mount.querySelectorAll('.worker-shelved .worker-mini'),
        (card) => card.getAttribute('data-bead-id')
      ),
      summary: mount
        .querySelector('.worker-shelved__summary')
        ?.textContent?.trim(),
      counts: mount
        .querySelector('.worker-kpi__chip--pr')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    }));

    // W-6 is the session-registered row every fixture draws.
    const expected = {
      ids: ['W-7'],
      summary: '보관 1',
      counts: 'PR 4 · 대기 3 · 보관 1'
    };
    expect(shelves).toEqual([expected, expected]);
  });

  test('leaves both states out of 자동 머지 N and 일괄 머지', async () => {
    const { worker, monitor } = await drawHeldRows();
    monitorTransport.mockClear();

    /** @type {HTMLButtonElement} */ (
      monitor.querySelector('.mon-merge-all')
    ).click();

    expect(worker.querySelector('.worker-merge-all')?.textContent?.trim()).toBe(
      '▶ 자동 머지 1'
    );
    expect(monitorTransport).toHaveBeenCalledWith(
      'worker-merge-queue-add-all',
      expect.objectContaining({ targets: ['W-6'] })
    );
  });

  test('sends the PR of the card with [보관 해제] and says a changed PR in words', async () => {
    const { worker, monitor } = await drawHeldRows();
    const answer = {
      applied: false,
      conflict: false,
      reason: 'target_changed'
    };
    const sent = [];

    for (const [mount, transport] of /** @type {Array<[HTMLElement, any]>} */ ([
      [worker, workerTransport],
      [monitor, monitorTransport]
    ])) {
      transport.mockClear();
      transport.mockResolvedValueOnce(answer);
      const button = /** @type {HTMLButtonElement|null|undefined} */ (
        cardsByBead(mount).get('W-22')?.querySelector('.worker-mini__shelve')
      );
      button?.click();
      await vi.waitFor(() =>
        expect(document.querySelector('.toast')).not.toBeNull()
      );
      sent.push([
        transport.mock.calls[0],
        document.querySelector('.toast')?.textContent
      ]);
      document.querySelector('.toast')?.remove();
    }

    const expected = [
      [
        'worker-merge-shelve',
        expect.objectContaining({
          bead_id: 'W-22',
          on: false,
          pr_url: `${PR_URL}22`
        })
      ],
      'W-22 · PR이 바뀌어 보관을 풀지 않았습니다. 카드의 PR을 확인한 뒤 다시 누르세요.'
    ];
    expect(sent).toEqual([expected, expected]);
  });

  test('says on both tabs why a sent merge needs a person', async () => {
    const { worker, monitor } = await drawHeldRows({
      merge_shelved: { 'W-7': { at: NOW - HOUR } },
      merge_sends: {
        [`${PR_URL}22`]: {
          request_id: 'send-1',
          bead_id: 'W-22',
          pr_url: `${PR_URL}22`,
          head_sha: '22'.repeat(20),
          target_base: 'main',
          turn_id: 'turn-1',
          sent_at: NOW - HOUR,
          deadline_at: NOW,
          process: null,
          exit: null,
          wait: 'evidence_missing'
        }
      }
    });

    const states = [worker, monitor].map((mount) => {
      const { badge, lines, foot } = wordsOf(mount, 'W-22');
      return { badge, lines, merge: foot[0] };
    });

    const expected = {
      badge: '조치 필요',
      lines: [
        '보낸 병합 명령이 끝났는지 확인할 기록이 없습니다. 세션에 요청해 병합 차례를 정리하면 다시 병합할 수 있습니다'
      ],
      merge: '머지'
    };
    expect(states).toEqual([expected, expected]);
  });
});

test('late delivery uses the deferred retry on both tabs', async () => {
  const bead_id = 'Y-3';
  fixture.extra_rows = [row(bead_id, { status: 'open' })];
  const retry = {
    attempts: 1,
    origin_attempt_id: 'a',
    cause: 'network',
    next_at: NOW - HOUR,
    max: 3
  };
  const attempt = makeAttempt({
    bead_id,
    attempt_id: 'a',
    status: 'retry_wait',
    retry,
    finished_at: NOW - HOUR
  });
  const { worker, monitor } = await drawBothTabs(undefined, {
    attempts: { a: attempt },
    lineages: [
      {
        ...retry,
        bead_id,
        next_at: NOW + HOUR,
        deferred_reason: 'provider_gate'
      }
    ]
  });

  for (const mount of [worker, monitor]) {
    const tile = cardsByBead(mount).get(bead_id);
    expect(tile?.textContent).toContain('공급자');
    expect(tile?.querySelector('.rtile__retry-now.op-btn')).toBeTruthy();
  }
});

describe('card parity between the Worker and Monitor tabs (UI-f2sy §10)', () => {
  test.each([true, false])(
    'sends the direct handoff on both tabs only after confirmation (%s)',
    async (accepted) => {
      const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(accepted);
      const project = path.join(tmp_root, '.claude', 'projects', '-test');
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, 'direct-session.jsonl'), '{}\n');
      const home = vi.spyOn(os, 'homedir').mockReturnValue(tmp_root);
      fixture.extra_rows = [
        row('Y-2', {
          status: 'in_progress',
          metadata: {
            route: 'quick_fix',
            session_ref: 'claude:direct-session@host'
          }
        })
      ];

      try {
        const { worker, monitor } = await drawBothTabs();

        for (const [mount, send] of /** @type {const} */ ([
          [worker, workerTransport],
          [monitor, monitorTransport]
        ])) {
          const card = cardsByBead(mount).get('Y-2');
          const trigger = card
            ?.querySelector('.rtile__finish')
            ?.nextElementSibling?.querySelector('.worker-actions__open');
          trigger?.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
          );
          expect(trigger?.getAttribute('aria-expanded')).toBe('true');
          const button = card?.querySelector(
            '[role="menuitem"].rtile__handoff'
          );
          expect(document.activeElement).toBe(button);
          expect(button).toBeTruthy();
          /** @type {HTMLElement} */ (button).click();
          expect(confirm).toHaveBeenCalledWith(
            expect.stringContaining('작업 폴더·대기열·실행 방식')
          );
          if (!accepted) {
            expect(send).not.toHaveBeenCalledWith(
              'session-worker-handoff',
              expect.anything()
            );
            continue;
          }
          expect(send).toHaveBeenCalledWith('session-worker-handoff', {
            bead_id: 'Y-2',
            root_dir: WS
          });
        }
      } finally {
        home.mockRestore();
        confirm.mockRestore();
      }
    }
  );

  test.each([true, false])(
    'sends a Worker override only after confirmation (%s)',
    async (accepted) => {
      const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(accepted);
      try {
        const raw = rawQueue();
        const bead_id = 'Y-3';
        const attempt_id = 'exit-3';
        fixture.extra_rows = [row(bead_id, { status: 'open' })];

        const { worker, monitor } = await drawBothTabs(undefined, {
          attempts: {
            ...raw.attempts,
            [attempt_id]: makeAttempt({
              bead_id,
              attempt_id,
              exec: 'session',
              status: 'failed',
              cause: 'session_exited',
              started_at: NOW - HOUR,
              finished_at: NOW - 1
            })
          }
        });

        for (const [mount, send] of /** @type {const} */ ([
          [worker, workerTransport],
          [monitor, monitorTransport]
        ])) {
          const tile = cardsByBead(mount).get(bead_id);
          const trigger = tile?.querySelector(
            '.rtile__foot [aria-label="다른 작업"]'
          );
          trigger?.dispatchEvent(
            new KeyboardEvent('keydown', { key: ' ', bubbles: true })
          );
          const button = tile?.querySelector(
            '.rtile__foot [role="menuitem"].rtile__handoff'
          );
          expect(button?.textContent?.trim()).toBe('자동 실행으로 전환');
          expect(button).toBeTruthy();
          /** @type {HTMLElement} */ (button).click();
          expect(confirm).toHaveBeenCalledWith(
            expect.stringContaining('작업 폴더·대기열·실행 방식')
          );
          if (!accepted) {
            expect(send).not.toHaveBeenCalledWith(
              'worker-attempt-resume',
              expect.anything()
            );
            continue;
          }
          expect(send).toHaveBeenCalledWith(
            'worker-attempt-resume',
            expect.objectContaining({
              attempt_id,
              exec_override: { exec: 'worker' }
            })
          );
        }
      } finally {
        confirm.mockRestore();
      }
    }
  );

  test('stands every lane bead of the fixture on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const worker_ids = [...cardsByBead(worker).keys()];
    const monitor_ids = [...cardsByBead(monitor).keys()];

    expect(monitor_ids.sort()).toEqual(SHARED_BEADS);
    expect(worker_ids.filter((id) => monitor_ids.includes(id)).sort()).toEqual(
      SHARED_BEADS
    );
  });

  test('draws the same chips, badges and buttons for every bead both tabs show', async () => {
    const { worker, monitor } = await drawBothTabs();

    const worker_cards = cardsByBead(worker);
    const monitor_cards = cardsByBead(monitor);

    expect(partsByBead(monitor_cards, SHARED_BEADS)).toEqual(
      partsByBead(worker_cards, SHARED_BEADS)
    );
  });

  test('draws the same bound chip on a quick_fix issue from the quick fix bindings', async () => {
    const preset_store = {
      get: () => ({
        revision: 4,
        presets: [
          {
            id: 'q1',
            name: '빠른 수정',
            applies_to: 'quick_fix',
            settings: { impl_runtime: 'claude' }
          }
        ],
        chip_bindings: { complex: null, frontend: null, backend: null },
        quick_fix_chip_bindings: {
          complex: 'q1',
          frontend: null,
          backend: null
        }
      }),
      set: () => {},
      subscribe: () => () => {}
    };
    const { worker, monitor } = await drawBothTabs(undefined, {}, preset_store);

    const worker_cards = cardsByBead(worker);
    const monitor_cards = cardsByBead(monitor);

    expect(
      monitor_cards.get('Q-1')?.querySelector('.judgement-chip--bound')
    ).toBeInstanceOf(HTMLElement);
    expect(
      worker_cards.get('Q-1')?.querySelector('.judgement-chip--bound')
    ).toBeInstanceOf(HTMLElement);
    expect(partsByBead(monitor_cards, SHARED_BEADS)).toEqual(
      partsByBead(worker_cards, SHARED_BEADS)
    );
  });

  test.each([true, false])(
    'shows the same conflict retry time and permission on both PR cards (auto merge %s)',
    async (auto_merge) => {
      const bead_id = 'W-3';
      const head = '13'.repeat(20);
      const retry = {
        cause: 'session_failed:no_result',
        origin_attempt_id: 'retry-pr',
        attempts: 1,
        max: 3,
        next_at: NOW + HOUR
      };
      const attempt = makeAttempt({
        attempt_id: 'retry-pr',
        bead_id,
        repo: WS,
        target_base: 'main',
        conflict_resolution: true,
        status: 'retry_wait',
        retry,
        cause: retry.cause,
        started_at: NOW - HOUR,
        finished_at: NOW,
        head_oid: head,
        pr_url: 'https://github.com/example/repo/pull/13'
      });

      const { worker, monitor } = await drawBothTabs(undefined, {
        auto_merge,
        attempts: { [attempt.attempt_id]: attempt },
        lineages: [{ ...retry, bead_id }],
        merge_queue: [
          {
            bead_id,
            authority: {
              source: 'automatic',
              target_base: 'main',
              requested_head_sha: head
            },
            resolution: {
              state: 'yielded',
              subject_bead_id: bead_id,
              attempt_id: attempt.attempt_id,
              head_ref: 'bead/13',
              base_ref: 'main',
              dispatch_head_sha: head,
              deadline_at: NOW,
              yielded_at: NOW,
              settled_at: null
            }
          }
        ]
      });

      const controls = [worker, monitor].map((mount) => {
        const card = mount.querySelector('.worker-mini[data-bead-id="W-3"]');
        const button = /** @type {HTMLButtonElement|null} */ (
          card?.querySelector('.worker-mini__merge')
        );
        return {
          label: button?.textContent?.trim(),
          disabled: button?.disabled,
          title: button?.title,
          badge: card?.querySelector('.worker-mini__badge')?.textContent?.trim()
        };
      });
      expect(controls[0]).toEqual(controls[1]);
      expect(controls[0].label).toBe('충돌 해소 후 머지');
      expect(controls[0].disabled).toBe(!auto_merge);
      expect(controls[0].title).toContain(
        auto_merge ? '충돌 해소 재시도 대기' : '자동 머지 꺼짐'
      );
      expect(controls[0].badge).toContain('15:00');
    }
  );

  test('labels the pinned foreign PR merge button with the target name on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const labels = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount).get('W-4')?.querySelector('.worker-mini__merge')
          ?.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
    );

    expect(labels).toEqual([
      '머지 ↗ research-repo-template',
      '머지 ↗ research-repo-template'
    ]);
  });

  test('names the stopped-cleanup button 정리 재시도 on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const labels = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount).get('W-2')?.querySelector('.worker-mini__merge')
          ?.textContent || ''
      ).trim()
    );

    expect(labels).toEqual(['정리 재시도', '정리 재시도']);
  });

  test('draws [완료로 내리기] on the merged stopped-cleanup row on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      pr_wait: rawQueue().pr_wait.map((/** @type {any} */ entry) =>
        entry.bead_id === 'W-2'
          ? { ...entry, merge_sha: 'c'.repeat(40) }
          : entry
      )
    });

    const labels = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount).get('W-2')?.querySelector('.worker-mini__settle')
          ?.textContent || ''
      ).trim()
    );

    expect(labels).toEqual(['완료로 내리기', '완료로 내리기']);
    expect(
      partsOf(/** @type {HTMLElement} */ (cardsByBead(monitor).get('W-2')))
    ).toEqual(
      partsOf(/** @type {HTMLElement} */ (cardsByBead(worker).get('W-2')))
    );
  });

  test('draws [폐기] on the pinned session-registered external row on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const labels = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount).get('W-6')?.querySelector('.worker-mini__discard')
          ?.textContent || ''
      ).trim()
    );

    expect(labels).toEqual(['폐기', '폐기']);
  });

  test('draws the foreign handoff badge on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs();

    const texts = [worker, monitor].map(
      (mount) => cardsByBead(mount).get('W-5')?.textContent || ''
    );

    for (const text of texts) {
      expect(text).toContain('외부 PR · 사람 조치 필요');
    }
  });

  test('draws the same persisted refusal and owner actions on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      external_wait_feedback: {
        'w-0123456789ab': {
          bead_id: 'E-1',
          kind: 'session_resume',
          reason: 'owner_alive',
          at: NOW,
          version: 7,
          session_ref: 'claude:s1@host',
          owner_tmux: 'dev:@1.%7'
        }
      }
    });

    const cards = [worker, monitor].map(
      (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get('E-1'))
    );

    expect(partsOf(cards[0])).toEqual(partsOf(cards[1]));
    for (const card of cards) {
      expect(card.textContent).toContain('외부 작업 완료');
      expect(
        card.querySelector('.external-wait__feedback')?.textContent
      ).toContain('원래 세션이 열려 있어 새로 열지 않았습니다');
      expect(card.querySelectorAll('[data-feedback-action]')).toHaveLength(2);
    }
  });

  test('draws the capacity lines and the run-now button on the external wait card', async () => {
    const { worker, monitor } = await drawBothTabs();

    for (const mount of [worker, monitor]) {
      const card = /** @type {HTMLElement} */ (cardsByBead(mount).get('E-1'));
      expect(card.querySelectorAll('.external-job__note')).toHaveLength(2);
      expect(
        card
          .querySelector('[data-external-wait-op="external_wait_takeover"]')
          ?.textContent?.trim()
      ).toBe('▶ 바로 실행');
    }
  });

  test.each(
    /** @type {const} */ ([
      'no_launch_record',
      'workflow_local_profile_missing'
    ])
  )(
    'replaces run-now with the same %s explanation on both tabs',
    async (takeover_blocker) => {
      const { worker, monitor } = await drawBothTabs(takeover_blocker);

      const worker_card = /** @type {HTMLElement} */ (
        cardsByBead(worker).get('E-1')
      );
      const monitor_card = /** @type {HTMLElement} */ (
        cardsByBead(monitor).get('E-1')
      );

      expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
      for (const card of [worker_card, monitor_card]) {
        const notes = card.querySelectorAll('.external-job__note');
        expect(notes).toHaveLength(3);
        expect(notes[2].textContent).toContain('바로 실행 불가 ·');
        expect(
          card.querySelector('[data-external-wait-op="external_wait_takeover"]')
        ).toBeNull();
      }
    }
  );

  test.each([true, false])(
    'draws the same automatic-resume hold on a failed tile (legacy stop %s)',
    async (legacy_stop) => {
      const attempts = Object.fromEntries(
        ['O-1', 'K-1'].map((bead_id) => [
          `failure-${bead_id}`,
          {
            ...makeAttempt({
              attempt_id: `failure-${bead_id}`,
              bead_id,
              status: 'failed',
              started_at: NOW - 2 * HOUR,
              finished_at: NOW - HOUR,
              transport: 'hub',
              cause:
                bead_id === 'O-1'
                  ? 'result_line_missing_after_correction'
                  : 'session_failed:no_result',
              session_id: `session-${bead_id}`
            }),
            ...(bead_id === 'O-1'
              ? { attempt_failure_resume_pending: true }
              : {})
          }
        ])
      );
      const dir = hubAttemptDirectory(WS, 'failure-K-1');
      fs.mkdirSync(dir, { recursive: true });
      if (legacy_stop) {
        writeHubRecord(dir, 'stop.json', {
          attempt_id: 'failure-K-1',
          reason: 'no_result'
        });
      }
      vi.mocked(readBeadTimeline).mockImplementation((_ws, bead_id) =>
        bead_id === 'O-1'
          ? [
              'auto_retry',
              'auto_retry',
              'auto_retry',
              'auto_recovery',
              'manual_resume'
            ].map((detail, index) => ({
              kind: 'dispatched',
              bead_id,
              attempt_id: `child-${index}`,
              event_id: `dispatch-${index}`,
              detail,
              summary: 'Worker 창',
              at: NOW - HOUR * (7 - index)
            }))
          : []
      );
      const { worker, monitor } = await drawBothTabs(undefined, { attempts });
      vi.mocked(readBeadTimeline).mockReset();

      const worker_cards = cardsByBead(worker);
      const monitor_cards = cardsByBead(monitor);
      const worker_tile = /** @type {HTMLElement} */ (worker_cards.get('O-1'));
      const monitor_tile = /** @type {HTMLElement} */ (
        monitor_cards.get('O-1')
      );
      expect(partsOf(monitor_tile)).toEqual(partsOf(worker_tile));
      for (const tile of [worker_tile, monitor_tile]) {
        expect(tile.textContent).toContain(
          '결과 줄을 한 번 요청했지만 응답에 없어 창을 닫았습니다'
        );
        expect(tile.textContent).toContain(
          '자동 재시도 3회 · 자동 복구 1회 · 수동 작업 재개 1회'
        );
        expect(
          tile.querySelector('.rtile__hd-main .wait-verdict')?.textContent
        ).toContain('자동 재개 대기');
        expect(tile.textContent).toContain('Worker에 작업 재개 요청');
        expect(tile.textContent).not.toContain('지금 재시도');
      }
      for (const cards of [worker_cards, monitor_cards]) {
        expect(cards.get('K-1')?.textContent).toContain('실패');
        expect(cards.get('K-1')?.textContent).not.toContain('자동 재개 대기');
        expect(
          cards
            .get('K-1')
            ?.textContent?.includes('결과 줄이 없어 허브가 창을 닫았습니다')
        ).toBe(legacy_stop);
      }
    }
  );

  test.each([
    [
      'background_wait_timeout',
      '백그라운드 대기 시간 초과로 45분 뒤 창을 닫았습니다.'
    ],
    [
      'result_correction_failed',
      '결과 줄을 요청할 수 없어 보정을 종료했습니다.'
    ],
    [
      'result_correction_unknown',
      '결과 줄 요청의 전달 여부를 확인할 수 없어 보정을 종료했습니다.'
    ],
    [
      'result_correction_timeout',
      '결과 줄 요청 뒤 120초 동안 작업 진전이 없어 창을 닫았습니다.'
    ],
    [
      'result_line_missing_after_correction',
      '결과 줄을 한 번 요청했지만 응답에 없어 창을 닫았습니다.'
    ]
  ])(
    'shows hub failure cause %s on both cards and in their failure details',
    async (cause, sentence) => {
      const attempt = makeAttempt({
        attempt_id: 'correction-O-1',
        bead_id: 'O-1',
        status: 'failed',
        transport: 'hub',
        started_at: NOW - 2 * HOUR,
        finished_at: NOW - HOUR,
        cause
      });
      const { worker, monitor } = await drawBothTabs(undefined, {
        attempts: { 'correction-O-1': attempt }
      });

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get('O-1');
        expect(card?.querySelector('.rtile__cause')?.textContent?.trim()).toBe(
          sentence
        );
        card
          ?.querySelector('button.rtile__failure-badge')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const detail = cardsByBead(mount)
          .get('O-1')
          ?.querySelector('.rtile__failure-pop');
        expect(detail?.textContent).toContain(sentence);
        expect(
          detail?.querySelector('.rtile__failure-more code')?.textContent
        ).toBe(cause);
      }
    }
  );

  test('draws the same log-view control on a PR 대기 row whose completion failed', async () => {
    const log_path = path.join(tmp_root, 'state', 'deploy.log');
    const { worker, monitor } = await drawBothTabs(undefined, {
      completion_intents: {
        'W-1': {
          target_base: 'main',
          phase: 'needs_human',
          subject: { role: 'root', bead_id: 'W-1' },
          active_op: null,
          terminal_reason: { stage: 'deploy', reason: 'x', log_path },
          auto_resolution: null,
          paused_resolution: null
        }
      }
    });

    const controls = [worker, monitor].map((mount) => {
      const control = /** @type {HTMLElement|null} */ (
        cardsByBead(mount)
          .get('W-1')
          ?.querySelector('[data-seam="log-view-open"]') || null
      );
      return control
        ? {
            text: control.textContent?.trim(),
            data: { ...control.dataset }
          }
        : null;
    });

    expect(controls[0]).toEqual({
      text: '로그 보기',
      data: {
        seam: 'log-view-open',
        workspace: WS,
        logSource: 'completion',
        logId: 'W-1',
        logPath: log_path
      }
    });
    expect(controls[1]).toEqual(controls[0]);
    expect(
      partsOf(/** @type {HTMLElement} */ (cardsByBead(monitor).get('W-1')))
    ).toEqual(
      partsOf(/** @type {HTMLElement} */ (cardsByBead(worker).get('W-1')))
    );
  });

  // UI-3v1h §5.5: 이 저장소에 멤버가 없는 전역 target도 두 탭에 같은 칩을 세운다.
  test('draws the same provider gate from a hold another workspace observed', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      provider_hold: {
        claude: {
          since: NOW - HOUR,
          generation: 3,
          targets: [
            {
              target_id: 't-elsewhere',
              origin: '/elsewhere',
              kind: 'outage',
              model: 'opus',
              account: null,
              detail: 'overloaded_529',
              last_error: 'API Error: 529 Overloaded',
              resets_at: null,
              rearm_count: 0,
              attempt_ids: [],
              next_probe_at: NOW + HOUR
            }
          ]
        }
      }
    });

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('Q-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('Q-1')
    );
    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    expect(
      worker_card.querySelector('.worker-dep--gate-provider_outage')
    ).not.toBeNull();
  });

  test('projects a Codex attempt held on its Agy review in both tabs', async () => {
    const raw = rawQueue();
    const id = 'att-r1';
    const model = 'gemini-4-neon-high';
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...raw.attempts,
        [id]: {
          ...raw.attempts[id],
          status: 'paused',
          runner: 'codex',
          cause: 'provider_outage:usage_limit'
        }
      },
      provider_hold: {
        agy: {
          since: NOW - HOUR,
          generation: 3,
          targets: [
            {
              target_id: 'agy-review-target',
              kind: 'usage_limit',
              model,
              account: 'a'.repeat(64),
              detail: 'usage_limit',
              limit_kind: 'gemini-individual',
              attempt_ids: [id],
              next_probe_at: NOW + HOUR
            }
          ]
        }
      }
    });

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('R-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('R-1')
    );
    expect(worker_card.classList.contains('rtile--provider-hold')).toBe(true);
    expect(worker_card.textContent).toContain(model);
    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test.each([true, false])(
    'guides the same Claude login hold in both tabs with a matching account=%s',
    async (matching) => {
      const email = 'held@example.com';
      const raw = rawQueue();
      const attempt_id = 'att-r1';
      __setWorkerAccountCatalogForTest({
        listClaude: async () => ({
          ok: true,
          accounts: [
            {
              email: matching ? email : 'other@example.com',
              number: 4,
              status: 'ok'
            }
          ]
        })
      });
      teardown.push(__resetWorkerQueueForTest);
      await __refreshWorkerAccountCatalogForTest();
      const { worker, monitor } = await drawBothTabs(undefined, {
        attempts: {
          ...raw.attempts,
          [attempt_id]: {
            ...raw.attempts[attempt_id],
            status: 'paused',
            runner: 'claude',
            claude_account: email,
            cause: 'provider_outage:credential'
          }
        },
        provider_hold: {
          claude: {
            since: NOW - HOUR,
            generation: 3,
            targets: [
              {
                target_id: 'credential-target',
                kind: 'outage',
                model: 'opus',
                account: email,
                detail: 'credential',
                attempt_ids: [attempt_id],
                next_probe_at: NOW + HOUR
              }
            ]
          }
        }
      });

      for (const mount of [worker, monitor]) {
        const card = /** @type {HTMLElement} */ (cardsByBead(mount).get('R-1'));
        expect(
          card.querySelector('.rtile__held-summary')?.textContent?.trim()
        ).toBe(`${matching ? '계정 4' : email} 로그인 풀림 · 재로그인 필요`);
        const guide = vi.fn();
        mount.addEventListener('claude-relogin-guide', guide);
        const button = /** @type {HTMLButtonElement|null} */ (
          card.querySelector('.rtile__foot .rtile__relogin')
        );
        if (matching) {
          expect(button?.classList.contains('op-btn')).toBe(true);
          button?.click();
          expect(guide).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ detail: email })
          );
        } else {
          expect(button).toBeNull();
        }
      }
    }
  );

  test('shows completion relationships on both tabs', async () => {
    fixture.extra_rows = [
      row('D-2', {
        dependencies: [
          { issue_id: 'D-2', depends_on_id: 'D-1', type: 'blocks' },
          { issue_id: 'D-2', depends_on_id: 'X-1', type: 'discovered-from' }
        ]
      }),
      row('D-3', {
        status: 'closed',
        closed_at: new Date(NOW - HOUR).toISOString(),
        dependencies: [
          { issue_id: 'D-3', depends_on_id: 'D-2', type: 'blocks' },
          { issue_id: 'D-3', depends_on_id: 'D-1', type: 'blocks' }
        ]
      })
    ];

    const { worker, monitor } = await drawBothTabs();

    for (const tab of [worker, monitor]) {
      const cards = cardsByBead(tab);
      for (const [id, labels] of Object.entries({
        'D-1': ['→ D-2'],
        'X-1': ['파생 D-2'],
        'D-3': ['⛓ D-2', '🔓 D-1']
      })) {
        const card = cards.get(id);
        const chips =
          card?.querySelectorAll('.worker-deps .worker-dep__open') || [];
        expect(Array.from(chips, (chip) => chip.textContent?.trim())).toEqual(
          labels
        );
        expect(
          card?.querySelector('.worker-mini__row2 + .worker-deps')
        ).toBeTruthy();
        expect(
          card?.querySelector('.worker-deps + .worker-mini__row3')
        ).toBeTruthy();
      }
    }
  });

  test('shows an issue closed outside the Worker in both done lanes', async () => {
    const { worker, monitor } = await drawBothTabs();

    expect(
      worker.querySelector('#worker-pane-done [data-bead-id="X-1"]')
    ).not.toBeNull();
    expect(monitor.querySelectorAll('[data-bead-id="X-1"]')).toHaveLength(1);
  });

  test('places a deferred issue on both shelves', async () => {
    const { worker, monitor } = await drawBothTabs();

    const counts = [worker, monitor].map(
      (mount) =>
        mount.querySelectorAll(
          '.worker-deferred .worker-card[data-bead-id="F-1"]'
        ).length
    );

    expect(counts).toEqual([1, 1]);
  });

  test('stands an inspection issue only on the Worker inspection shelf (UI-n1uo)', async () => {
    const { worker, monitor } = await drawBothTabs();

    expect(
      worker.querySelector('.worker-hygiene [data-bead-id="H-1"]')
    ).not.toBeNull();
    expect(monitor.querySelector('[data-bead-id="H-1"]')).toBeNull();
  });

  test('draws ⏸ 보류로 전환 on the shelved row on both tabs (UI-0d9i §3.1)', async () => {
    const { worker, monitor } = await drawBothTabs();

    const holders = [worker, monitor].map((mount) =>
      Array.from(mount.querySelectorAll('.worker-mini__defer')).map((button) =>
        button.closest('[data-bead-id]')?.getAttribute('data-bead-id')
      )
    );

    expect(holders).toEqual([['W-7'], ['W-7']]);
  });

  test('moves a deferred PR row from PR 대기 to 보류 on both tabs (UI-0d9i §3.4)', async () => {
    const { worker, monitor } = await drawBothTabs();

    const locations = [worker, monitor].map((mount) => ({
      pr_wait: mount.querySelectorAll('.worker-mini[data-bead-id="W-8"]')
        .length,
      deferred: mount.querySelectorAll(
        '.worker-deferred .worker-card[data-bead-id="W-8"]'
      ).length
    }));

    expect(locations).toEqual([
      { pr_wait: 0, deferred: 1 },
      { pr_wait: 0, deferred: 1 }
    ]);
  });

  test('offers ↺ 되살리기 on each deferred shelf', async () => {
    const { worker, monitor } = await drawBothTabs();

    const counts = [worker, monitor].map(
      (mount) =>
        mount.querySelectorAll(
          '.worker-deferred [data-bead-id="F-1"] .worker-card__revive'
        ).length
    );

    expect(counts).toEqual([1, 1]);
  });

  /**
   * Y-1's residue disposition failure, which a newer session took over by
   * claiming the bead (UI-68r5 §3.4): the bead is `in_progress` with a
   * `session_ref` entry the failed attempt never recorded, and it still sits
   * in the waiting lane.
   *
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  async function drawYieldedBead(serial = false) {
    fixture.extra_rows = [
      row('Y-1', {
        status: 'in_progress',
        metadata: {
          route: 'quick_fix',
          session_ref: 'claude:successor-session@host'
        }
      })
    ];
    const raw = rawQueue();
    return drawBothTabs(undefined, {
      ...(serial
        ? {
            serial_lanes: [
              {
                id: 's1',
                entries: [{ bead_id: 'Y-1', added_at: NOW - HOUR }]
              }
            ]
          }
        : { queue: [...raw.queue, { bead_id: 'Y-1', added_at: NOW - HOUR }] }),
      attempts: {
        ...raw.attempts,
        'att-y1': makeAttempt({
          attempt_id: 'att-y1',
          bead_id: 'Y-1',
          status: 'failed',
          finished_at: NOW - 2 * HOUR,
          cause: 'stale_work_unresolved',
          cause_detail: { summary: 'remote_branch_owner' },
          bead_session_ref: 'claude:earlier-session@host',
          ...(serial ? { serial_lane_id: 's1' } : {})
        })
      }
    });
  }

  test('draws no serial occupant row for a bead a session took over on both tabs', async () => {
    const { worker, monitor } = await drawYieldedBead(true);

    const drawn = [worker, monitor].map(
      (mount) => mount.querySelectorAll('[data-bead-id="Y-1"]').length
    );

    expect(drawn).toEqual([1, 1]);
  });

  test('draws the same card on the worker and monitor tabs for a bead a session took over', async () => {
    const { worker, monitor } = await drawYieldedBead();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('Y-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('Y-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws a bead a session took over as one session tile with no failure on both tabs', async () => {
    const { worker, monitor } = await drawYieldedBead();

    const cards = [worker, monitor].map((mount) =>
      Array.from(mount.querySelectorAll('[data-bead-id="Y-1"]')).map(
        (card) => ({
          failed: (card.textContent || '').includes('⚠ 실패'),
          discard: card.querySelector('.rtile__discard') !== null,
          resume: card.querySelector('.rtile__resume') !== null
        })
      )
    );

    expect(cards).toEqual([
      [{ failed: false, discard: false, resume: false }],
      [{ failed: false, discard: false, resume: false }]
    ]);
  });
});
