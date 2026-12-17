/** @vitest-environment node */
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  HOUR,
  NOW,
  WS,
  cardsByBead,
  decorateQueue,
  drawBothTabs,
  drawDirectDeploy,
  fixture,
  makeAttempt,
  monitorTransport,
  partsOf,
  rawQueue,
  row,
  teardown,
  tmp_root,
  workerRepoId,
  workerTransport
} from './card-parity-fixture.js';

test.each([
  [
    'exited',
    '배포 결과 확인 중',
    'Worker가 서비스에 반영됐는지 자동으로 확인하고 있습니다.'
  ],
  [
    'readback',
    '배포 결과 확인 필요',
    '배포 실행은 끝났지만 서비스에 반영됐는지 확인되지 않았습니다.'
  ]
])(
  'distinguishes a direct deployment exit from service success (%s)',
  async (state, label, detail) => {
    const { worker, monitor, bead_id } = await drawDirectDeploy(
      'running',
      NOW - HOUR,
      state
    );

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get(bead_id);
      expect(card?.textContent).toContain(label);
      expect(card?.textContent).toContain(detail);
      expect(
        card?.querySelector('[role=progressbar],.rtile__elapsed')
      ).toBeNull();
      expect(!!card?.querySelector('.worker-repo-op__confirm-deployment')).toBe(
        state === 'readback'
      );
    }
  }
);

test('focuses the existing diagnosis without opening a second session from either card', async () => {
  const { worker, monitor, bead_id } = await drawDirectDeploy(
    'running',
    null,
    'held',
    true
  );

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get(bead_id);
    const button = /** @type {HTMLButtonElement} */ (
      card?.querySelector('button.worker-repo-op__resolve')
    );
    expect(card?.textContent).toContain(
      '자동 해소 세션 열림 · Codex · 원인 확인 중'
    );
    expect(
      card?.querySelector('.worker-mini__badge')?.textContent
    ).not.toContain('진단');
    expect(button.textContent?.trim()).toBe('해소 세션 열기');
    expect(
      card?.querySelector('.worker-repo-op__confirm-deployment')
    ).toBeNull();
    button.click();
  }

  for (const send of [workerTransport, monitorTransport]) {
    expect(send).toHaveBeenCalledWith(
      'worker-resolve-in-session',
      expect.objectContaining({
        operation_id: 'deploy-wait',
        focus_only: 'resolve',
        focus_started: NOW - HOUR
      })
    );
  }
});

test('opens the exact held deployment for diagnosis from either card', async () => {
  const { worker, monitor, bead_id } = await drawDirectDeploy(
    'running',
    null,
    'held'
  );

  for (const view of [worker, monitor]) {
    const button = cardsByBead(view)
      .get(bead_id)
      ?.querySelector('button.worker-repo-op__resolve');
    /** @type {HTMLButtonElement} */ (button).click();
    expect(
      cardsByBead(view)
        .get(bead_id)
        ?.querySelector('button.worker-repo-op__resolve:disabled')
    ).not.toBeNull();
  }

  for (const send of [workerTransport, monitorTransport]) {
    expect(send).toHaveBeenCalledWith(
      'worker-resolve-in-session',
      expect.objectContaining({
        repo_id: WS,
        operation_id: 'deploy-wait',
        attempt_id: 'deploy-attempt',
        target_sha: 'c'.repeat(40),
        expected_revision: expect.any(Number)
      })
    );
  }
});

test.each([
  ['queued', '배포 대기', null, null],
  ['retry_pending', '배포 재시도 대기', null, null],
  ['running', '배포 상태 확인 필요', NOW - HOUR, null],
  ['running', '배포 상태 확인 필요', null, null],
  ['running', '배포 재시도 대기', null, 'retry_pending'],
  ['running', '배포 실패', null, 'failed'],
  ['running', '배포 성공 · 정리 대기', null, 'succeeded'],
  ['running', '배포 시간 초과 · 서비스 확인 필요', null, 'held'],
  ['succeeded', '착지 정리 중', null, null]
])(
  'renders a direct landing deploy in both tabs (%s, %s, %s, record %s)',
  async (state, label, started_at, operation_state) => {
    const { worker, monitor, bead_id } = await drawDirectDeploy(
      state,
      started_at,
      operation_state
    );

    for (const view of [worker, monitor]) {
      expect(view.querySelectorAll(`[data-bead-id="${bead_id}"]`)).toHaveLength(
        1
      );
      const card = cardsByBead(view).get(bead_id);
      expect(card?.textContent).toContain(label);
      const check = card?.querySelector(
        'button.worker-repo-op__confirm-deployment'
      );
      const diagnose = card?.querySelector('button.worker-repo-op__resolve');
      if (operation_state === 'held') {
        expect(check?.textContent?.trim()).toBe('배포 확인 후 보류 해제');
        expect(diagnose?.textContent?.trim()).toBe('세션에서 해결');
      } else {
        expect(check).toBeNull();
        expect(diagnose).toBeNull();
      }
      expect(card?.textContent).not.toMatch(
        /정리 재시도|선행 대기|🚀|상세 로그/
      );
      if (operation_state !== 'failed') {
        expect(card?.textContent).not.toContain('실패');
      }
      expect(
        card?.querySelector('.rtile__resolve, .rtile__handoff, .rtile__resume')
      ).toBeNull();
      expect(
        card?.querySelector('.rtile__elapsed')?.getAttribute('data-ts') ?? null
      ).toBeNull();
    }
  }
);

test.each([false, true])(
  'binds only an unambiguous quick_fix verification in both tabs (ambiguous=%s)',
  async (ambiguous) => {
    const bead_id = 'QV-1';
    const head_sha = 'f'.repeat(40);
    const raw = rawQueue();
    const check = {
      schema: 1,
      kind: 'verify',
      state: 'running',
      repo_id: WS,
      target_base: 'main',
      target_sha: head_sha,
      verify_stage: 'post_merge',
      subjects: [{ bead_id, merged_sha: head_sha }],
      started_at: NOW - 5000
    };
    fixture.extra_rows = [row(bead_id, { status: 'resolved' })];

    const { worker, monitor } = await drawBothTabs(
      undefined,
      {
        queue: [...raw.queue, { bead_id, added_at: NOW - HOUR }],
        attempts: {
          ...raw.attempts,
          verify: makeAttempt({
            attempt_id: 'verify',
            bead_id,
            status: 'running',
            started_at: NOW - HOUR,
            quickfix_lane: true,
            quickfix_landing: {
              cursor: 'repo_operations',
              head_sha,
              reason: null
            }
          })
        },
        repo_operations: {
          check,
          other: {
            ...check,
            subjects: [
              { bead_id, merged_sha: ambiguous ? head_sha : 'a'.repeat(40) }
            ]
          }
        }
      },
      undefined,
      [bead_id]
    );

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get(bead_id);
      if (ambiguous) {
        expect(card?.querySelector('.merge-live')).toBeNull();
        continue;
      }
      expect(card?.querySelector('.merge-live')?.textContent).toContain('검증');
      expect(card?.querySelector('.merge-live__indeterminate')).toBeTruthy();
      expect(card?.querySelector('.rtile__elapsed')).toBeNull();
    }
  }
);

test.each([false, true])(
  'opens only the current quick_fix deployment from either tab (mobile=%s)',
  checkCurrentDeployment
);

/** @param {boolean} mobile */
async function checkCurrentDeployment(mobile) {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  vi.stubGlobal('matchMedia', () => ({
    matches: mobile,
    addEventListener() {},
    removeEventListener() {}
  }));
  teardown.push(() => vi.unstubAllGlobals());
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.mocked(workerRepoId).mockReturnValue(WS);
  teardown.push(() => vi.mocked(workerRepoId).mockReset());
  const bead_id = 'DW-2';
  const attempt_id = 'att-dw2';
  const head_sha = 'e'.repeat(40);
  const log_path = path.join(tmp_root, 'current.log');
  const request = {
    schema: 1,
    kind: 'deploy',
    repo_id: WS,
    target_base: 'main',
    target_sha: head_sha,
    subjects: [{ bead_id, merged_sha: head_sha }],
    state: 'failed',
    attempt_id: 'previous',
    log_path: path.join(tmp_root, 'old.log')
  };
  const current = {
    ...request,
    state: 'running',
    retry_of: 'original',
    attempt_id: 'current',
    started_at: NOW - 50000,
    log_path
  };
  const raw = rawQueue();
  fixture.extra_rows = [row(bead_id, { status: 'resolved' })];
  const queue = {
    queue: [...raw.queue, { bead_id, added_at: NOW - HOUR }],
    attempts: {
      ...raw.attempts,
      [attempt_id]: makeAttempt({
        attempt_id,
        bead_id,
        status: 'waiting',
        cause: 'landing_deploy_wait',
        quickfix_lane: true,
        repo: WS,
        target_base: 'main',
        quickfix_landing: {
          cursor: 'repo_operations',
          head_sha,
          reason: null,
          deploy_wait: {
            repo: WS,
            target_base: 'main',
            attempt_id,
            bead_id,
            merged_sha: head_sha,
            state: 'running',
            operation_id: 'original',
            started_at: NOW - HOUR
          }
        }
      })
    },
    repo_operations: { original: request, successor: current }
  };
  const get = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input) => {
      const query = new URL(String(input), 'http://localhost').searchParams;
      return Response.json(
        query.get('view') === 'summary'
          ? {
              ok: true,
              status: 'running',
              attempt: { id: 'current', started_at: NOW - 12000, offset: 0 },
              line: 'building bundle',
              typical_ms: mobile ? null : 24000,
              step: { name: '번들 생성', index: 2, total: 5 }
            }
          : {
              ok: true,
              path: log_path,
              running: true,
              attempts: [],
              preamble: []
            }
      );
    });

  const { worker, monitor } = await drawBothTabs(undefined, queue, undefined, [
    bead_id
  ]);

  for (const view of [worker, monitor]) {
    const card = cardsByBead(view).get(bead_id);
    expect(card?.textContent).toContain('🚀 배포 중');
    await vi.waitFor(() =>
      expect(card?.textContent).toContain('building bundle')
    );
    expect(card?.textContent).toMatch(/번들 생성\s*2\/5.*12초째/s);
    const bar = card?.querySelector('[role=progressbar]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('40');
    expect(card?.querySelector('.rtile__elapsed')).toBeNull();
    const button = card?.querySelector('button.merge-live__open');
    expect(button?.getAttribute('data-log-path')).toBe(log_path);
    expect(button?.textContent).toContain('상세 로그');
    /** @type {HTMLButtonElement} */ (button).click();
  }
  expect(
    get.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter((url) => url.pathname === '/api/repo-ops-log')
      .map((url) => url.searchParams.get('id'))
  ).toEqual(['successor', 'successor', 'successor']);
  const consumed = /** @type {any} */ (
    decorateQueue(WS, {
      ...queue,
      repo_operations: {
        original: request,
        successor: {
          ...current,
          retry: { consumed_key: ['a', 'b', 'c'], first_failed_at: NOW - 30000 }
        }
      }
    })
  );
  expect(consumed.attempts[attempt_id].quickfix_deploy.started_at).toBeNull();
  expect(consumed.attempts[attempt_id].quickfix_deploy).toMatchObject({
    attempt_id: 'current',
    first_failed_at: NOW - 30000
  });
  for (const mismatch of [
    { repo_id: '/other' },
    { attempt_id: ['current'] },
    { attempt_id: ' ' },
    { target_sha: 'f'.repeat(40) },
    { target_base: 'other' },
    { kind: 'verify' }
  ]) {
    const projected = /** @type {any} */ (
      decorateQueue(WS, {
        ...queue,
        repo_operations: {
          original: request,
          successor: { ...current, ...mismatch }
        }
      })
    );
    expect(projected.attempts[attempt_id].quickfix_deploy).toBeUndefined();
  }
  expect(queue.attempts[attempt_id]).not.toHaveProperty('quickfix_deploy');
}

describe('deploy condition wait card parity between the Worker and Monitor tabs (dotfiles-rnyd9)', () => {
  /**
   * CW-1's quick_fix landing stopped at its deploy step on a `[deploy]` exit
   * 75: the attempt stays `failed` for the settlement resume, and the card
   * reads it as a wait.
   *
   * @param {boolean} [fix_wait]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  function drawConditionWait(fix_wait = false) {
    fixture.extra_rows = [
      row('CW-1', { status: 'resolved', metadata: { route: 'quick_fix' } })
    ];
    const raw = rawQueue();
    return drawBothTabs(
      undefined,
      {
        fix_waits: fix_wait
          ? {
              'CW-1': {
                bead_id: 'dotfiles-fix',
                state: 'waiting',
                entered_at: NOW - HOUR
              }
            }
          : {},
        queue: [...raw.queue, { bead_id: 'CW-1', added_at: NOW - HOUR }],
        attempts: {
          ...raw.attempts,
          'att-c1': makeAttempt({
            attempt_id: 'att-c1',
            bead_id: 'CW-1',
            status: 'failed',
            started_at: NOW - 2 * HOUR,
            finished_at: NOW - HOUR,
            quickfix_lane: true,
            quickfix_landing: {
              cursor: 'repo_operations',
              head_sha: 'c'.repeat(40),
              reason: 'condition_wait'
            },
            cause: 'quickfix_landing_failed:condition_wait',
            cause_detail: { summary: 'live checkout has uncommitted edits' }
          })
        }
      },
      undefined,
      ['CW-1']
    );
  }

  test('draws the fix wait id and remaining limit identically on both tabs', async () => {
    const { worker, monitor } = await drawConditionWait(true);

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('CW-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('CW-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    expect(worker_card.textContent).toContain('수정 대기 · dotfiles-fix');
    expect(worker_card.textContent).toContain('47시간');
  });

  test('draws the same condition-wait card on the worker and monitor tabs', async () => {
    const { worker, monitor } = await drawConditionWait();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('CW-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('CW-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws the ⏳ 배포 조건 대기 chip and the 대기 status on both tabs', async () => {
    const { worker, monitor } = await drawConditionWait();

    const cards = [worker, monitor].map((mount) => {
      const card = /** @type {HTMLElement} */ (
        mount.querySelector('.rtile[data-bead-id="CW-1"]')
      );
      return {
        chip: card.querySelector('.rtile__failure-badge')?.textContent?.trim(),
        status: card.querySelector('.rtile__elapsed')?.textContent?.trim(),
        danger: card.classList.contains('rtile--failed')
      };
    });

    const expected = {
      chip: '⏳ 배포 조건 대기',
      status: '대기',
      danger: false
    };
    expect(cards).toEqual([expected, expected]);
  });
});

describe('failed tile card parity between the Worker and Monitor tabs (UI-lx9o §6)', () => {
  test('restarts only a runner mismatch without a session from both tabs', async () => {
    fixture.extra_rows = [row('FT-1'), row('FT-2')];
    const attempts = Object.fromEntries(
      ['runner_mismatch', 'remote_branch_owner'].map((summary, index) => {
        const attempt_id = `failed-${index}`;
        return [
          attempt_id,
          makeAttempt({
            attempt_id,
            bead_id: `FT-${index + 1}`,
            status: 'failed',
            finished_at: NOW - HOUR,
            cause: 'stale_work_unresolved',
            cause_detail: { summary }
          })
        ];
      })
    );

    const { worker, monitor } = await drawBothTabs(undefined, { attempts });
    for (const mount of [worker, monitor]) {
      const cards = cardsByBead(mount);
      const card = cards.get('FT-1');
      const restart = /** @type {HTMLButtonElement} */ (
        card?.querySelector('.rtile__resume')
      );
      expect(card?.querySelector('.rtile__cause')?.textContent).toContain(
        '실행기'
      );
      expect(restart.getAttribute('aria-label')).toBe('처음부터 시작');
      expect(restart.title).toContain('파일');
      expect(restart.disabled).toBe(false);
      expect(
        cards.get('FT-2')?.querySelector('.rtile__resume:disabled')
      ).toBeTruthy();
      restart.click();
    }

    for (const send of [workerTransport, monitorTransport]) {
      expect(send).toHaveBeenCalledWith(
        'worker-attempt-resume',
        expect.objectContaining({
          attempt_id: 'failed-0',
          restart: true,
          expected_revision: expect.any(Number),
          ...(send === monitorTransport ? { root_dir: WS } : {})
        })
      );
    }
  });

  /**
   * FT-1's quick_fix landing failed at its deploy step: the attempt stays
   * `failed`, and the card says it with one badge and one cause sentence.
   *
   * @param {boolean} [confirmed]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  function drawFailedLanding(confirmed = false) {
    fixture.extra_rows = [
      row('FT-1', { status: 'resolved', metadata: { route: 'quick_fix' } })
    ];
    const raw = rawQueue();
    return drawBothTabs(
      undefined,
      {
        queue: [...raw.queue, { bead_id: 'FT-1', added_at: NOW - HOUR }],
        ...(confirmed
          ? {
              repo_operations: {
                'dep-f1': {
                  schema: 1,
                  kind: 'deploy',
                  state: 'failed',
                  repo_id: WS,
                  subjects: [{ bead_id: 'FT-1', merged_sha: 'c'.repeat(40) }],
                  failure: { code: 'script_failed' }
                }
              }
            }
          : {}),
        attempts: {
          ...raw.attempts,
          'att-f1': makeAttempt({
            attempt_id: 'att-f1',
            bead_id: 'FT-1',
            status: 'failed',
            started_at: NOW - 2 * HOUR,
            finished_at: NOW - HOUR,
            quickfix_lane: true,
            quickfix_landing: {
              cursor: 'repo_operations',
              head_sha: 'c'.repeat(40),
              reason: 'script_failed',
              ...(confirmed ? { deploy_operation_id: 'dep-f1' } : {}),
              failed_step: 'repo_operations'
            },
            cause: 'quickfix_landing_failed:script_failed'
          })
        }
      },
      undefined,
      ['FT-1']
    );
  }

  test('offers session resolution and cleanup retry after confirmed deployment failure', async () => {
    const { worker, monitor } = await drawFailedLanding(true);

    for (const view of [worker, monitor]) {
      const card = cardsByBead(view).get('FT-1');
      expect(card?.querySelector('.rtile__resume')?.textContent).toContain(
        '정리 재시도'
      );
      expect(card?.querySelector('.rtile__resolve')?.textContent).toContain(
        '세션에서 해결'
      );
      expect(
        card?.querySelector('.worker-repo-op__confirm-deployment')
      ).toBeNull();
    }
  });

  test('draws the same failed card on the worker and monitor tabs', async () => {
    const { worker, monitor } = await drawFailedLanding();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('FT-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('FT-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws one status badge and the cause sentence on both tabs', async () => {
    const { worker, monitor } = await drawFailedLanding();

    const cards = [worker, monitor].map((mount) => {
      const card = /** @type {HTMLElement} */ (
        mount.querySelector('.rtile[data-bead-id="FT-1"]')
      );
      return {
        badges: Array.from(
          card.querySelectorAll('.rtile__failure-badge, .wait-verdict')
        ).map((el) => el.textContent?.replace(/\s+/g, ' ').trim()),
        cause: card.querySelector('.rtile__cause')?.textContent?.trim(),
        elapsed: card.querySelector('.rtile__elapsed')
      };
    });

    const expected = {
      badges: ['⛔ 착지 실패 · 배포 실행'],
      cause: '스크립트가 0이 아닌 코드로 끝났습니다.',
      elapsed: null
    };
    expect(cards).toEqual([expected, expected]);
  });
});

describe('prerequisite wait card parity between the Worker and Monitor tabs (UI-ey6v §3.3)', () => {
  /**
   * L-1 stopped mid-implementation on the open blocker L-2 and still has the
   * failed attempt it left behind in serial lane s1, the rokit-471 shape. The
   * lane occupancy comes from the server's real `activeLaneLineages`.
   *
   * @param {Record<string, any>} [attempt_patch]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  function drawPrerequisiteWait(attempt_patch = {}) {
    fixture.extra_rows = [
      row('L-1', {
        status: 'in_progress',
        dependencies: [
          { issue_id: 'L-1', depends_on_id: 'L-2', type: 'blocks' }
        ]
      }),
      row('L-2')
    ];
    const raw = rawQueue();
    return drawBothTabs(undefined, {
      serial_lanes: [
        {
          id: 's1',
          entries: [
            { bead_id: 'L-2', added_at: NOW - 2 * HOUR },
            { bead_id: 'L-1', added_at: NOW - HOUR }
          ]
        }
      ],
      attempts: {
        ...raw.attempts,
        'att-l1-old': makeAttempt({
          attempt_id: 'att-l1-old',
          bead_id: 'L-1',
          status: 'failed',
          started_at: NOW - 4 * HOUR,
          finished_at: NOW - 3 * HOUR,
          cause: 'session_failed',
          serial_lane_id: 's1'
        }),
        'att-l1-wait': makeAttempt({
          attempt_id: 'att-l1-wait',
          bead_id: 'L-1',
          status: 'waiting',
          started_at: NOW - 2 * HOUR,
          finished_at: NOW - HOUR,
          cause: 'prerequisite_unmet',
          base_oid: 'a'.repeat(40),
          head_oid: 'b'.repeat(40),
          serial_lane_id: 's1',
          cause_detail: {
            summary: '선행 L-2가 닫혀야 합니다',
            blockers: [{ id: 'L-2', rig: null, status: 'open' }],
            bead_status: 'in_progress'
          },
          ...attempt_patch
        })
      }
    });
  }

  test('draws the same prerequisite wait card on the worker and monitor tabs', async () => {
    const { worker, monitor } = await drawPrerequisiteWait();

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('L-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('L-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
  });

  test('draws the wait badge, the blocker chip and the discard on both tabs', async () => {
    const { worker, monitor } = await drawPrerequisiteWait();

    const cards = [worker, monitor].map((mount) => {
      const card = /** @type {HTMLElement} */ (cardsByBead(mount).get('L-1'));
      return {
        tile: card.classList.contains('rtile--waiting'),
        badge: card.querySelector('.wait-verdict summary')?.textContent?.trim(),
        chip: card.querySelector('.worker-dep--pred')?.textContent?.trim(),
        discard: card.querySelector('.rtile__discard')?.textContent?.trim(),
        withdraw: card.querySelector('.rtile__withdraw') !== null,
        session: card.querySelector('.rtile__resolve') !== null
      };
    });

    const expected = {
      tile: true,
      badge: '⛓ 선행 대기',
      chip: '⛓ L-2',
      discard: '폐기',
      withdraw: false,
      session: false
    };
    expect(cards).toEqual([expected, expected]);
  });

  test.each(['prerequisite_unmet', 'session_recovery_wait'])(
    'draws one serial ghost beside the tile for %s on both tabs',
    async (cause) => {
      const { worker, monitor } = await drawPrerequisiteWait({ cause });

      const drawn = [worker, monitor].map((mount) => {
        const ghosts = mount.querySelectorAll(
          '.worker-mini--ghost[data-bead-id="L-1"]'
        );
        const ghost = ghosts[0];
        return {
          ghosts: ghosts.length,
          tile: mount.querySelector('.rtile[data-bead-id="L-1"]') !== null,
          head: mount.querySelector('[data-bead-id="L-2"]') !== null,
          badge: ghost?.textContent?.includes('대기 · 점유'),
          draggable: ghost?.getAttribute('draggable'),
          queue_index: ghost?.getAttribute('data-queue-index'),
          count: ghost
            ?.closest('.worker-pane')
            ?.querySelector('.worker-pane__count')
            ?.textContent?.trim()
        };
      });

      const expected = {
        ghosts: 1,
        tile: true,
        head: true,
        badge: true,
        draggable: 'false',
        queue_index: null,
        count: '2'
      };
      expect(drawn).toEqual([expected, expected]);
    }
  );
});
