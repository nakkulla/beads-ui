/** @vitest-environment node */
import { describe, expect, test, vi } from 'vitest';
import {
  HOUR,
  NOW,
  WS,
  cardsByBead,
  decorateQueue,
  drawBothTabs,
  fixture,
  getWorkerRuntime,
  iso,
  makeAttempt,
  overTheWire,
  partsOf,
  rawQueue,
  row,
  stubBd,
  warmServerCaches
} from './card-parity-fixture.js';

describe('card parity between the Worker and Monitor tabs (UI-f2sy §10)', () => {
  test('renders the same gauges, verified wait and read-only filters in both tabs', async () => {
    const resources = {
      at_ms: NOW,
      cores: 16,
      bytes: 64 * 2 ** 30,
      idle_pct: 25,
      memory_used: 32 * 2 ** 30,
      memory_pressure: 'normal',
      mode: 'observe',
      target: 10,
      granted: 2,
      issues: { cpu: 4.6, rss: 6.3 * 2 ** 30 },
      shared: { cpu: 1.4, rss: null },
      rows: {
        'R-1': {
          cpu: 4.6,
          rss: 6.3 * 2 ** 30,
          queue_check: {
            kind: 'test',
            phase: 'running',
            at_ms: NOW,
            since_ms: NOW - 3000,
            granted: 2,
            reused: false,
            base_changed: true
          },
          history: [{ at_ms: NOW, cpu: 4.6 }]
        },
        'W-1': {
          cpu: null,
          rss: null,
          history: [],
          verification: {
            kind: 'test',
            state: 'waiting',
            requested: 6,
            granted: 0,
            reason: 'capacity',
            since_ms: NOW - 42000,
            next_check_ms: NOW + 8000
          }
        }
      }
    };

    const { worker, monitor } = await drawBothTabs(undefined, { resources });

    for (const mount of [worker, monitor]) {
      const summary = mount.querySelector('.resource-summary');
      expect(
        summary
          ?.querySelector('[aria-label="전체 CPU"]')
          ?.getAttribute('aria-valuenow')
      ).toBe('75');
      expect(
        summary
          ?.querySelector('[aria-label="전체 메모리"]')
          ?.getAttribute('aria-valuenow')
      ).toBe('50');
      expect(summary?.textContent).toContain('메모리 압박 정상');
      expect(
        Array.from(
          summary?.querySelectorAll('.resource-cpu-track i') || [],
          (part) => parseFloat(/** @type {HTMLElement} */ (part).style.width)
        )
      ).toEqual([expect.closeTo(28.75), 8.75, 37.5, 25]);
      const running = cardsByBead(mount).get('R-1');
      const waiting = cardsByBead(mount).get('W-1');
      expect(running?.textContent).toContain('29%');
      expect(running?.textContent).toContain('6.3GB');
      expect(running?.textContent).toMatch(/검증 실행\s*3초/);
      expect(running?.textContent).toContain('기준 변경');
      expect(running?.textContent).toContain('새 검증 실행');
      expect(running?.querySelectorAll('[role="meter"]')).toHaveLength(2);
      expect(waiting?.textContent).toContain('검증 자리 대기 42초');
      expect(waiting?.querySelector('[role="meter"]')).toBeNull();
      const button = running?.querySelector('button.resource-detail');
      if (!(button instanceof HTMLButtonElement)) {
        throw new Error('missing detail');
      }
      button.click();
      expect(running?.querySelector('svg[role="img"]')).toBeTruthy();
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
      expect(document.activeElement).toBe(button);
      const filter = mount.querySelector('[data-resource-filter="waiting"]');
      if (!(filter instanceof HTMLButtonElement)) {
        throw new Error('missing filter');
      }
      filter.click();
      expect(filter.getAttribute('aria-pressed')).toBe('true');
      expect(cardsByBead(mount).get('R-1')?.hidden).toBe(true);
      expect(cardsByBead(mount).get('W-1')?.hidden).toBe(false);
    }
  });

  test('distinguishes pressure from slot waits and explains daily execution costs in both tabs', async () => {
    const resources = {
      at_ms: NOW,
      cores: 8,
      bytes: 2 ** 35,
      issues: { cpu: null, rss: null },
      shared: { cpu: null, rss: null },
      mode: 'auto',
      history_summary: {
        warnings: 1,
        days: [
          {
            day: '2026-12-15',
            wait_count: 2,
            pressure_wait_ms: 17000,
            capacity_wait_ms: 3000,
            repeat_ms: 21000,
            failure_then_success: 1,
            unknown_pressure: 3,
            misses: { changed: 4 },
            outcomes: { failed: 1, cancelled: 2 }
          }
        ]
      },
      rows: {
        'W-1': {
          cpu: null,
          rss: null,
          history: [],
          verification: {
            kind: 'test',
            state: 'waiting',
            requested: 6,
            granted: 0,
            reason: 'capacity',
            since_ms: NOW - 22000,
            wait_started_ms: NOW - 22000,
            wait_deadline_ms: NOW + 98000,
            next_check_ms: NOW + 3000,
            wait_kind: 'resource_wait',
            wait_reason: 'cpu_delay'
          }
        }
      }
    };

    const { worker, monitor } = await drawBothTabs(undefined, { resources });

    for (const mount of [worker, monitor]) {
      const card = cardsByBead(mount).get('W-1');
      expect(card?.textContent).toContain('부하 대기 22초');
      expect(card?.textContent).toContain('3초 뒤 재확인');
      expect(card?.textContent).toContain('CPU 여유 부족');
      expect(card?.textContent).not.toContain('자리 부족');
      const detail = card?.querySelector('.resource-content');
      card
        ?.querySelector('button.resource-detail')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const history = detail?.querySelector('details');
      history?.querySelector('summary')?.click();
      expect(history?.open).toBe(true);
      expect(detail?.textContent).toContain('최근 7일');
      expect(detail?.textContent).toContain('반복 실행 21초');
      expect(detail?.textContent).toContain('입력 변경 4건');
      expect(detail?.textContent).toContain('취소 2건');
      expect(detail?.textContent).toMatch(/실패 후 성공\s+1건/);
    }
  });

  test('renders the same agy usage badge in both running cards', async () => {
    const raw_queue = rawQueue();
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...raw_queue.attempts,
        'att-r1': {
          ...raw_queue.attempts['att-r1'],
          runner: 'agy',
          model: 'gemini-4-neon-high',
          usage: {
            input_tokens: 42,
            output_tokens: 3,
            cache_read_input_tokens: 100
          }
        }
      }
    });

    const badges = [worker, monitor].map((mount) =>
      mount.querySelector('.rtile[data-bead-id="R-1"] .worker-usage')
    );
    for (const badge of badges) {
      expect(badge?.textContent?.trim()).toBe('agy τ 45 · 단가 없음');
    }
    expect(badges[1]?.outerHTML).toBe(badges[0]?.outerHTML);
  });

  test('distinguishes verification repair while preserving conflict controls and the quiet PR row', async () => {
    const raw_queue = rawQueue();
    const pr_wait = [
      ...raw_queue.pr_wait,
      { bead_id: 'S-1', added_at: NOW - HOUR }
    ];
    const conflict = await drawBothTabs(undefined, { pr_wait });

    const repair = await drawBothTabs(undefined, {
      pr_wait,
      attempts: {
        ...raw_queue.attempts,
        'att-s1': { ...raw_queue.attempts['att-s1'], verify_repair: true }
      }
    });

    for (const selector of [
      '.rtile[data-bead-id="S-1"]',
      '.worker-mini:not(.worker-mini--ghost)[data-bead-id="S-1"]'
    ]) {
      const cards = [
        conflict.worker,
        conflict.monitor,
        repair.worker,
        repair.monitor
      ].map((mount) =>
        Array.from(mount.querySelectorAll(/** @type {string} */ (selector)))
      );
      const expected = partsOf(/** @type {HTMLElement} */ (cards[0][0]));
      for (const [index, matches] of cards.entries()) {
        expect(matches).toHaveLength(1);
        const is_repair = index >= 2 && selector.startsWith('.rtile');
        expect(partsOf(/** @type {HTMLElement} */ (matches[0]))).toEqual(
          is_repair
            ? expected
                .map((part) => part.replace(/ 충돌 해소$/, ' 검증 복구 중'))
                .sort()
            : expected
        );
      }
    }
  });

  test('draws the same hold badge and continuation controls for a session PR on both tabs', async () => {
    const raw_queue = rawQueue();
    const bead_id = 'W-3';
    const sha = 'a'.repeat(40);
    const { worker, monitor } = await drawBothTabs(undefined, {
      pr_wait: raw_queue.pr_wait.map(
        (/** @type {{ bead_id: string }} */ entry) =>
          entry.bead_id === bead_id ? { ...entry, external: true } : entry
      ),
      completion_intents: {
        [bead_id]: {
          session_pr: true,
          target_base: 'main',
          phase: 'holding',
          active_op: null,
          subject: { role: 'root', bead_id, head_sha: sha, merged_sha: null },
          hold: {
            class: 'pre_merge_hold',
            cause: 'verify_failure',
            reason: 'script_failed',
            head_sha: sha
          },
          terminal_reason: null,
          auto_resolution: null
        }
      }
    });

    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get(bead_id)
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get(bead_id)
    );
    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    expect(worker_card.textContent).toContain('세션에서 해결');
  });

  test('shows the spec authoring action on a non-blocking follow-up candidate in both tabs', async () => {
    const source = 'P-source';
    const followup = 'P-followup';
    fixture.extra_rows = [
      row(source),
      row(followup, {
        metadata: { route: 'spec_backed' },
        dependencies: [
          { issue_id: followup, depends_on_id: source, type: 'discovered-from' }
        ]
      })
    ];

    const { worker, monitor } = await drawBothTabs();

    for (const mount of [worker, monitor]) {
      const cards = cardsByBead(mount);
      const button = cards
        .get(followup)
        ?.querySelector('.worker-card__foot .worker-spec-authoring');
      expect(button?.textContent?.trim()).toBe('스펙 작성 세션');
      expect(button?.getAttribute('data-bead-id')).toBe(followup);
      expect(
        cards.get(source)?.querySelector('.worker-spec-authoring')
      ).toBeNull();
    }
  });

  test.each([
    ['missing', '후속 미배치 · 배치 요청 미확인'],
    ['pending', '후속 배치 확인 중'],
    ['changed', '후속 미배치 · 자리 재확인 필요'],
    ['held', '후속 배치 보류'],
    ['cancelled', '후속 배치 취소됨']
  ])(
    'renders the %s follow-up reason in the same candidate slot on both tabs',
    async (state, reason) => {
      const source_id = 'P-source';
      const id = 'P-child';
      fixture.extra_rows = [
        row(source_id),
        row(id, {
          dependencies: [
            { issue_id: id, depends_on_id: source_id, type: 'discovered-from' }
          ]
        })
      ];
      const patch = {
        attempts: {
          parent: makeAttempt({
            attempt_id: 'parent',
            bead_id: source_id,
            status: 'stopped'
          })
        },
        followup_requests:
          state === 'missing' ? {} : { [id]: { source_id, state } }
      };

      const { worker, monitor } = await drawBothTabs(undefined, patch);

      for (const mount of [worker, monitor]) {
        const card = cardsByBead(mount).get(id);
        expect(card?.textContent).toContain(reason);
        expect(
          Boolean(
            card?.querySelector(
              '.worker-card__foot [data-action="queue-remove"]'
            )
          )
        ).toBe(state === 'pending');
      }
    }
  );

  test('reads a shared source history once per projection even when it is empty', async () => {
    const source_id = 'P-source';
    fixture.extra_rows = [
      row(source_id),
      ...['P-first', 'P-second'].map((id) =>
        row(id, {
          dependencies: [
            { issue_id: id, depends_on_id: source_id, type: 'discovered-from' }
          ]
        })
      )
    ];
    stubBd();
    await warmServerCaches();
    const read = vi.spyOn(getWorkerRuntime().queueStore, 'readAttemptsForBead');

    decorateQueue(WS, rawQueue());

    expect(read.mock.calls.filter(([, id]) => id === source_id)).toHaveLength(
      1
    );
  });

  test.each(['admission', 'waiting'])(
    'renders spec_needed from %s on the blocker and original identically in both tabs',
    async (evidence) => {
      const blocker = 'P-spec';
      const original = 'P-original';
      fixture.extra_rows = [
        row(blocker, { metadata: { route: 'spec_backed' } }),
        row(original, {
          dependencies: [
            { issue_id: original, depends_on_id: blocker, type: 'blocks' }
          ]
        })
      ];

      const { worker, monitor } = await drawBothTabs(undefined, {
        queue: [{ bead_id: original, added_at: NOW }],
        ...(evidence === 'admission'
          ? {
              admission: {
                [original]: {
                  reason: 'prerequisite_unmet',
                  blockers: [{ id: blocker, rig: null, status: 'open' }]
                }
              }
            }
          : {
              attempts: {
                ...rawQueue().attempts,
                'att-original': makeAttempt({
                  attempt_id: 'att-original',
                  bead_id: original,
                  status: 'waiting',
                  started_at: NOW - HOUR,
                  finished_at: NOW - HOUR / 2,
                  cause: 'prerequisite_unmet',
                  cause_detail: {
                    blockers: [{ id: blocker, rig: null, status: 'open' }]
                  }
                })
              }
            })
      });

      for (const id of [blocker, original]) {
        const cards = [worker, monitor].map(
          (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get(id))
        );
        expect(cards[0]).toBeDefined();
        expect(cards[1]).toBeDefined();
        expect(partsOf(cards[0])).toEqual(partsOf(cards[1]));
        for (const card of cards) {
          expect(
            card
              .querySelector(
                '.worker-card__foot .worker-spec-authoring, .worker-mini__foot .worker-spec-authoring, .rtile__foot .worker-spec-authoring'
              )
              ?.textContent?.trim()
          ).toBe('스펙 작성 세션');
          expect(
            card
              .querySelector('.worker-spec-authoring')
              ?.getAttribute('data-bead-id')
          ).toBe(blocker);
          if (id === blocker) {
            expect(
              card.querySelector('[class$="__head"]')?.textContent
            ).toContain('✍️ 스펙 확정 필요');
          } else {
            expect(
              card.querySelector('.worker-dep--pred')?.textContent
            ).toContain(`⛓ ${blocker} ✍️`);
          }
        }
      }
    }
  );

  test.each(['queued', 'in_progress', 'published'])(
    'removes spec authoring displays when B becomes %s in both tabs',
    async (state) => {
      const blocker = 'P-spec';
      const original = 'P-original';
      fixture.extra_rows = [
        row(blocker, {
          status: state === 'in_progress' ? state : 'open',
          metadata: {
            route: 'spec_backed',
            ...(state === 'published'
              ? { spec_review: `self@${'a'.repeat(40)}` }
              : {})
          },
          ...(state === 'published' ? { spec_id: 'docs/spec.md' } : {})
        }),
        row(original, {
          dependencies: [
            { issue_id: original, depends_on_id: blocker, type: 'blocks' }
          ]
        })
      ];

      const { worker, monitor } = await drawBothTabs(undefined, {
        queue: [
          { bead_id: original, added_at: NOW },
          ...(state === 'queued' ? [{ bead_id: blocker, added_at: NOW }] : [])
        ],
        admission: {
          [original]: {
            reason: 'prerequisite_unmet',
            blockers: [{ id: blocker, rig: null, status: 'open' }]
          }
        }
      });

      for (const mount of [worker, monitor]) {
        expect(mount.querySelector('.worker-spec-authoring')).toBeNull();
        expect(mount.textContent).not.toContain('✍️');
      }
    }
  );

  test('shows matching spec progress and one Discord link on the original and prerequisite cards', async () => {
    const blocker = 'P-spec';
    const original = 'P-original';
    const url = 'https://discord.com/channels/101/202';
    vi.spyOn(
      getWorkerRuntime().interactiveLauncher,
      'readBridgeThreads'
    ).mockReturnValue(
      /** @type {any} */ (new Map([['draft-session', { url }]]))
    );
    fixture.extra_rows = [
      row(blocker, { metadata: { route: 'spec_backed' } }),
      row(original)
    ];

    const { worker, monitor } = await drawBothTabs(undefined, {
      queue: [{ bead_id: original, added_at: NOW }],
      admission: {
        [original]: {
          reason: 'prerequisite_unmet',
          blockers: [{ id: blocker, rig: null, status: 'open' }]
        }
      },
      interactive_sessions: {
        [`${blocker}:spec_authoring`]: {
          bead_id: blocker,
          kind: 'spec_authoring',
          provider: 'claude',
          state: 'live',
          settled_at: null,
          session_id: 'draft-session',
          pane_id: '%1',
          tmux_session: 'inquiry',
          tmux_window: blocker,
          launched_at: NOW - 180_000,
          turn_state: 'running',
          turn_state_since: NOW - 120_000,
          last_message: { text: '범위를 확인했습니다.', at: NOW - 60_000 }
        }
      }
    });

    for (const id of [original, blocker]) {
      const rows = [worker, monitor].map((mount) => {
        const card = cardsByBead(mount).get(id);
        const progress = card?.querySelector('.worker-spec-authoring-progress');
        expect(card?.querySelector('.worker-spec-authoring')).toBeNull();
        expect(
          card?.querySelectorAll('.interactive-session-discord')
        ).toHaveLength(1);
        expect(progress?.querySelector('a')?.getAttribute('href')).toBe(url);
        expect(progress?.textContent).toContain('작업 중 2분');
        expect(progress?.textContent).toContain('범위를 확인했습니다.');
        if (id === original) {
          expect(progress?.textContent).toContain(blocker);
        }
        return progress?.textContent;
      });
      expect(rows[0]).toBe(rows[1]);
    }
  });

  test.each([true, false])(
    'pairs each prerequisite with its own progress and thread when the bridge is %s',
    async (bridge_active) => {
      const original = 'P-original';
      const drafting = 'P-drafting';
      const startup = 'P-startup';
      const ids = [drafting, startup];
      const url = 'https://discord.com/channels/101/202';
      const launcher = getWorkerRuntime().interactiveLauncher;
      vi.spyOn(launcher, 'bridgeActive').mockReturnValue(bridge_active);
      vi.spyOn(launcher, 'readBridgeThreads').mockReturnValue(
        /** @type {any} */ (
          new Map([
            ['draft-session', { url }],
            ['inquiry-session', { url: 'https://discord.com/channels/101/303' }]
          ])
        )
      );
      fixture.extra_rows = [
        row(original),
        ...ids.map((id) => row(id, { metadata: { route: 'spec_backed' } }))
      ];
      const window = {
        kind: 'spec_authoring',
        provider: 'codex',
        state: 'live',
        settled_at: null,
        pane_id: '%1',
        tmux_session: 'inquiry',
        launched_at: NOW - 180_000
      };

      const { worker, monitor } = await drawBothTabs(undefined, {
        queue: [{ bead_id: original, added_at: NOW }],
        admission: {
          [original]: {
            reason: 'prerequisite_unmet',
            blockers: ids.map((id) => ({ id, rig: null, status: 'open' }))
          }
        },
        interactive_sessions: {
          [`${drafting}:spec_authoring`]: {
            ...window,
            bead_id: drafting,
            tmux_window: drafting,
            session_id: 'draft-session',
            turn_state: 'question',
            last_message: { text: '범위를 골라 주세요.', at: NOW - 50_000 }
          },
          [`${startup}:inquiry`]: {
            ...window,
            bead_id: startup,
            tmux_window: 'other',
            kind: 'inquiry',
            session_id: 'inquiry-session'
          },
          [`${startup}:spec_authoring`]: {
            ...window,
            bead_id: startup,
            tmux_window: startup,
            startup_wait: {
              kind: 'trust',
              fingerprint: 'trust-screen',
              since: NOW - 60_000
            }
          }
        }
      });

      const progress = [worker, monitor].map((mount) =>
        Array.from(
          cardsByBead(mount)
            .get(original)
            ?.querySelectorAll('.worker-spec-authoring-progress') || [],
          (line) => ({
            text: line.textContent?.replace(/\s+/g, ' ').trim(),
            url: line.querySelector('a')?.getAttribute('href') ?? null,
            pending:
              line.querySelector('button[disabled]')?.textContent?.trim() ??
              null
          })
        )
      );
      expect(progress[0]).toEqual([
        {
          text: `▤ ${drafting} 스펙 작성 · 확인 필요 · 범위를 골라 주세요. ↗ Discord`,
          url,
          pending: null
        },
        {
          text: `▤ ${startup} 스펙 작성 · 시작 화면 대기 · 폴더 신뢰 1분${bridge_active ? ' Discord 준비 중' : ''}`,
          url: null,
          pending: bridge_active ? 'Discord 준비 중' : null
        }
      ]);
      expect(progress[1]).toEqual(progress[0]);
    }
  );

  test('projects parallel running occupants before waiting rows without changing drop coordinates', async () => {
    const raw = rawQueue();
    raw.attempts['att-r1'].serial_lane_id = null;
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: raw.attempts
    });

    const cards = [worker, monitor].map((mount) => {
      const ghost = /** @type {HTMLElement} */ (
        mount.querySelector('.worker-mini--ghost[data-bead-id="R-1"]')
      );
      const lane = /** @type {HTMLElement} */ (
        ghost?.closest('.worker-wait__area--parallel, .worker-wait__lane')
      );
      expect(ghost).not.toBeNull();
      expect(ghost.textContent).toContain('실행 중 · 점유');
      expect(ghost.classList.contains('worker-mini--held')).toBe(false);
      expect(ghost.getAttribute('draggable')).toBe('false');
      expect(
        ghost.querySelector('[data-queue-index], [data-resume]')
      ).toBeNull();
      expect(ghost.closest('[data-row-index]')).toBeNull();
      expect(
        lane
          .querySelector('.worker-pane__count, .worker-wait__area-count')
          ?.textContent?.trim()
      ).toBe('4');
      expect(
        Array.from(lane.querySelectorAll('[data-row-index]'), (el) =>
          el.getAttribute('data-row-index')
        )
      ).toEqual(['0', '1']);
      expect(
        lane.querySelector('[data-bead-id]')?.getAttribute('data-bead-id')
      ).toBe('R-1');
      expect(mount.querySelector('.rtile[data-bead-id="R-1"]')).not.toBeNull();
      return partsOf(ghost);
    });

    expect(cards[0]).toEqual(cards[1]);
  });

  test('offers the same discard on a withdrawn candidate in both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...rawQueue().attempts,
        withdrawn: makeAttempt({
          attempt_id: 'withdrawn',
          bead_id: 'C-1',
          status: 'paused',
          withdrawn: {
            at: NOW - HOUR,
            from_status: 'running',
            from_cause: null
          }
        })
      }
    });
    const worker_card = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('C-1')
    );
    const monitor_card = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('C-1')
    );

    expect(partsOf(monitor_card)).toEqual(partsOf(worker_card));
    for (const card of [worker_card, monitor_card]) {
      expect(
        card
          .querySelector('.worker-card__foot .worker-mini__discard')
          ?.getAttribute('data-attempt-id')
      ).toBe('withdrawn');
    }
  });

  test('stands [이어하기] in the foot of a paused tile on both tabs (UI-6kj0 §3.2)', async () => {
    fixture.extra_rows = [row('P-1', { status: 'in_progress' })];
    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...rawQueue().attempts,
        'att-p1': makeAttempt({
          attempt_id: 'att-p1',
          bead_id: 'P-1',
          status: 'paused',
          started_at: NOW - HOUR,
          session_id: 'sid-p1'
        })
      }
    });
    const worker_tile = /** @type {HTMLElement} */ (
      cardsByBead(worker).get('P-1')
    );
    const monitor_tile = /** @type {HTMLElement} */ (
      cardsByBead(monitor).get('P-1')
    );

    for (const tile of [worker_tile, monitor_tile]) {
      expect(
        tile.querySelector('.rtile__foot .op-btn.rtile__resolve')
      ).not.toBeNull();
    }
    expect(partsOf(monitor_tile)).toEqual(partsOf(worker_tile));
  });
});

describe('prerequisites and follow-ups found during other work (UI-ntsg)', () => {
  const SOURCE = 'N-src';

  /**
   * @param {string} id
   * @param {Record<string, any>} [patch]
   */
  function found(id, patch = {}) {
    return row(id, {
      dependencies: [
        { issue_id: id, depends_on_id: SOURCE, type: 'discovered-from' }
      ],
      ...patch
    });
  }

  /**
   * @param {string} id
   * @param {string[]} blockers
   * @param {Record<string, any>} [patch]
   */
  function waitingFor(id, blockers, patch = {}) {
    return row(id, {
      dependencies: blockers.map((blocker) => ({
        issue_id: id,
        depends_on_id: blocker,
        type: 'blocks'
      })),
      ...patch
    });
  }

  /**
   * @param {HTMLElement} mount
   * @param {string} id
   */
  function cardOf(mount, id) {
    return /** @type {HTMLElement} */ (cardsByBead(mount).get(id));
  }

  /** @param {HTMLElement} card */
  function predecessorLabels(card) {
    return Array.from(card.querySelectorAll('.worker-dep--pred'), (chip) =>
      chip.textContent?.trim()
    );
  }

  /** @param {string} id */
  function admissionWait(id) {
    return {
      reason: 'prerequisite_unmet',
      blockers: [{ id, rig: null, status: 'open' }]
    };
  }

  test('says what each one is to its source in every lane of both tabs', async () => {
    const closed_at = iso(NOW - HOUR);
    fixture.extra_rows = [
      waitingFor(SOURCE, ['N-queue', 'N-pr', 'N-closed']),
      found('N-open'),
      found('N-queue'),
      found('N-run', { status: 'in_progress' }),
      found('N-pr', { status: 'resolved' }),
      found('N-done', { status: 'closed', closed_at }),
      found('N-closed', { status: 'closed', closed_at }),
      found('N-later', { status: 'deferred' })
    ];
    const raw = rawQueue();

    const { worker, monitor } = await drawBothTabs(undefined, {
      queue: [...raw.queue, { bead_id: 'N-queue', added_at: NOW - HOUR }],
      pr_wait: [...raw.pr_wait, { bead_id: 'N-pr', added_at: NOW - HOUR }],
      done: [...raw.done, { bead_id: 'N-done', added_at: NOW - HOUR }],
      attempts: {
        ...raw.attempts,
        'att-n': makeAttempt({
          attempt_id: 'att-n',
          bead_id: 'N-run',
          status: 'running',
          started_at: NOW - HOUR,
          session_id: 'sid-n'
        })
      }
    });

    const expected = {
      'N-open': '↩ 후속 N-src',
      'N-queue': '↩ 선행 N-src',
      'N-run': '↩ 후속 N-src',
      'N-pr': '↩ 선행 N-src',
      'N-done': '↩ 후속 N-src',
      'N-closed': '↩ 선행 N-src',
      'N-later': '↩ 후속 N-src'
    };
    for (const mount of [worker, monitor]) {
      for (const id of Object.keys(expected)) {
        const card = cardOf(mount, id);
        expect(card.querySelectorAll('[data-bead-origin]')).toHaveLength(1);
        expect(
          card.querySelector('.worker-chips')?.textContent || ''
        ).not.toMatch(/↩|N-src/);
      }
      expect(
        Object.fromEntries(
          Object.keys(expected).map((id) => [
            id,
            cardOf(mount, id)
              ?.querySelector('.worker-attrs')
              ?.firstElementChild?.textContent?.trim()
          ])
        )
      ).toEqual(expected);
      expect(
        cardOf(mount, SOURCE).querySelector('[data-bead-origin]')
      ).toBeNull();
    }
  });

  /** The original waits in the queue for one small prerequisite. */
  const SMALL_WAIT = {
    queue: [{ bead_id: 'N-src', added_at: NOW }],
    admission: { 'N-src': admissionWait('N-small') },
    direct_placement_notices: { 'N-small': { at: NOW - HOUR } }
  };

  test('asks a person to queue a small prerequisite on both cards of both tabs', async () => {
    fixture.extra_rows = [waitingFor(SOURCE, ['N-small']), found('N-small')];

    const { worker, monitor } = await drawBothTabs(undefined, SMALL_WAIT);

    for (const mount of [worker, monitor]) {
      const original = cardOf(mount, SOURCE);
      expect(predecessorLabels(original)).toEqual(['⛓ N-small 📥']);
      expect(
        original.querySelector('.worker-dep--pred')?.getAttribute('title')
      ).toContain('대기열에 직접 올려야 합니다');
      const small = cardOf(mount, 'N-small');
      expect(
        small.querySelector('.worker-card__reason')?.textContent?.trim()
      ).toBe('N-src 작업이 기다림 · 대기열에 직접 올리세요');
      expect(small.querySelector('.worker-card__place')).not.toBeNull();
    }
    for (const id of [SOURCE, 'N-small']) {
      expect(partsOf(cardOf(monitor, id))).toEqual(partsOf(cardOf(worker, id)));
    }
  });

  test('takes both marks away when the snapshot stops carrying them', async () => {
    fixture.extra_rows = [waitingFor(SOURCE, ['N-small']), found('N-small')];
    const { worker, monitor, queueStore, pipelineStore } = await drawBothTabs(
      undefined,
      SMALL_WAIT
    );
    for (const mount of [worker, monitor]) {
      expect(mount.textContent).toContain('📥');
      expect(mount.textContent).toContain('작업이 기다림');
    }

    queueStore.setSnapshot({
      root_dir: WS,
      queue: overTheWire({ ...queueStore.get(), direct_placement: undefined })
    });
    pipelineStore.set(
      overTheWire([
        { ...pipelineStore.get()?.[0], direct_placement: undefined }
      ]),
      pipelineStore.getWorkspacesState()
    );

    for (const mount of [worker, monitor]) {
      expect(predecessorLabels(cardOf(mount, SOURCE))).toEqual(['⛓ N-small']);
      expect(cardOf(mount, 'N-small').textContent).not.toContain(
        '작업이 기다림'
      );
    }
  });

  test.each(['queued', 'closed'])(
    'draws neither mark once the prerequisite is %s',
    async (state) => {
      fixture.extra_rows = [
        waitingFor(SOURCE, ['N-small']),
        found(
          'N-small',
          state === 'closed'
            ? { status: 'closed', closed_at: iso(NOW - HOUR) }
            : {}
        )
      ];

      const { worker, monitor } = await drawBothTabs(undefined, {
        ...SMALL_WAIT,
        queue: [
          ...SMALL_WAIT.queue,
          ...(state === 'queued' ? [{ bead_id: 'N-small', added_at: NOW }] : [])
        ]
      });

      for (const mount of [worker, monitor]) {
        expect(mount.textContent).not.toContain('📥');
        expect(mount.textContent).not.toContain('작업이 기다림');
      }
    }
  );

  test('draws one line for a small prerequisite whose stopped parent left it out', async () => {
    fixture.extra_rows = [waitingFor(SOURCE, ['N-small']), found('N-small')];

    const { worker, monitor } = await drawBothTabs(undefined, {
      ...SMALL_WAIT,
      attempts: {
        parent: makeAttempt({
          attempt_id: 'parent',
          bead_id: SOURCE,
          status: 'stopped'
        })
      }
    });

    for (const mount of [worker, monitor]) {
      expect(
        Array.from(
          cardOf(mount, 'N-small').querySelectorAll('.worker-card__reason'),
          (line) => line.textContent?.trim()
        )
      ).toEqual(['N-src 작업이 기다림 · 대기열에 직접 올리세요']);
    }
  });

  test('shows a kept window what it waits for, the same on both tabs', async () => {
    fixture.extra_rows = [
      waitingFor(SOURCE, ['N-small', 'N-spec'], { status: 'in_progress' }),
      found('N-small'),
      found('N-spec', { metadata: { route: 'spec_backed' } })
    ];
    const raw = rawQueue();

    const { worker, monitor } = await drawBothTabs(undefined, {
      attempts: {
        ...raw.attempts,
        'att-kept': {
          ...makeAttempt({
            attempt_id: 'att-kept',
            bead_id: SOURCE,
            status: 'running',
            started_at: NOW - HOUR,
            session_id: 'sid-kept'
          }),
          transport: 'hub',
          hub_phase: 'live',
          continuity: {
            phase: 'waiting',
            slot: false,
            reason: 'prerequisite',
            wait: 'prerequisite',
            stop_id: 'stop-1'
          },
          prerequisite_wait: {
            stop_id: 'stop-1',
            blockers: ['N-small', 'N-spec'].map((id) => ({
              id,
              rig: null,
              status: 'open'
            }))
          }
        }
      },
      direct_placement_notices: { 'N-small': { at: NOW - HOUR } }
    });

    for (const mount of [worker, monitor]) {
      const tile = cardOf(mount, SOURCE);
      expect(tile.classList.contains('rtile')).toBe(true);
      expect(predecessorLabels(tile)).toEqual(['⛓ N-small 📥', '⛓ N-spec ✍️']);
      expect(
        Array.from(
          tile.querySelectorAll('.worker-spec-authoring'),
          (button) => [
            button.textContent?.trim(),
            button.getAttribute('data-bead-id')
          ]
        )
      ).toEqual([['스펙 작성 세션', 'N-spec']]);
    }
    expect(partsOf(cardOf(monitor, SOURCE))).toEqual(
      partsOf(cardOf(worker, SOURCE))
    );
  });
});
