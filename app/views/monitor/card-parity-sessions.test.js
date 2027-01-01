/** @vitest-environment node */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { installation } from '../../../server/worker/difficulty.js';
import {
  HOUR,
  NOW,
  SESSION_FINISH_SENT,
  SHARED_BEADS,
  WS,
  cardsByBead,
  drawBothTabs,
  fixture,
  iso,
  makeAttempt,
  monitorTransport,
  partsByBead,
  partsOf,
  rawQueue,
  row,
  teardown,
  tmp_root,
  workerAttached,
  workerTransport
} from './card-parity-fixture.js';

describe('placement recommendation parity (UI-izba §4.7)', () => {
  /** @returns {Record<string, any>} */
  function placementPatch() {
    return {
      placement_status: { 'C-1': { state: 'ready', done: 1, total: 1 } },
      placement_relations: {}
    };
  }

  test('puts the recommendation immediately before manual placement in both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, placementPatch());

    for (const tab of [worker, monitor]) {
      const button = tab.querySelector(
        '.worker-card[data-bead-id="C-1"] .worker-card__recommend'
      );
      expect(
        button?.nextElementSibling?.classList.contains('worker-card__place')
      ).toBe(true);
    }
  });

  test('keeps every other chip, badge and button the same with placement material', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, placementPatch());

    expect(partsByBead(cardsByBead(monitor), SHARED_BEADS)).toEqual(
      partsByBead(cardsByBead(worker), SHARED_BEADS)
    );
  });

  /**
   * The Bead and checkbox state on each preview card.
   *
   * @param {Element} root
   * @returns {Array<Record<string, unknown>>}
   */
  function planIncludes(root) {
    return Array.from(root.querySelectorAll('.worker-plan__include')).map(
      (node) => {
        const box = /** @type {HTMLInputElement} */ (node);
        const holder = box.closest('.worker-card--preview');
        return {
          id: box.getAttribute('data-bead-id'),
          on_card: holder?.classList.contains('worker-card--preview'),
          text: (holder?.textContent || '').replace(/\s+/g, ' ').trim(),
          checked: box.checked,
          disabled: box.disabled,
          reference: holder?.classList.contains('worker-card--reference')
        };
      }
    );
  }

  /**
   * @param {Element} root
   * @param {string} selector
   */
  function press(root, selector) {
    /** @type {HTMLElement} */ (root.querySelector(selector)).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
  }

  test('draws the same preview checkboxes and pending candidate status on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(undefined, {
      placement_status: {
        'C-1': { state: 'ready', done: 1, total: 1 },
        'C-2': { state: 'pending', reason: 'judging', done: 0, total: 1 }
      },
      placement_relations: {}
    });

    press(worker, '.worker-plan__open');
    press(monitor, '.mon-plan__open');

    const worker_boxes = planIncludes(
      /** @type {Element} */ (worker.querySelector('#worker-pane-queue'))
    );
    expect(
      worker_boxes.map((box) => [
        box.id,
        box.on_card,
        box.checked,
        box.disabled
      ])
    ).toEqual([
      ['C-1', true, true, false],
      ['C-2', true, true, false],
      ['C-3', true, true, false]
    ]);
    expect(
      planIncludes(
        /** @type {Element} */ (
          monitor.querySelector(
            `#monitor-queue .mon2-sec--queue[data-root-dir="${WS}"]`
          )
        )
      )
    ).toEqual(worker_boxes);
    expect(
      [worker, monitor].map((mount) =>
        mount
          .querySelector('.worker-card[data-bead-id="C-2"] .worker-plan__state')
          ?.textContent?.trim()
      )
    ).toEqual([
      '판정 전 · jev 판정 중 (1쌍 중 0쌍 완료)',
      '판정 전 · jev 판정 중 (1쌍 중 0쌍 완료)'
    ]);
  });

  /**
   * The cards one waiting lane draws, in order: a lane row by its Bead id, a
   * preview or moved card as `preview:<id>`.
   *
   * @param {Element} root
   * @param {string} selector - The lane's drop zone.
   * @returns {string[]}
   */
  function laneSequence(root, selector) {
    const zone = root.querySelector(selector);
    return zone
      ? Array.from(
          zone.querySelectorAll(':scope > :not(.worker-pane__empty)'),
          (node) =>
            node.hasAttribute('data-preview-id')
              ? `preview:${node.getAttribute('data-preview-id')}`
              : node.getAttribute('data-bead-id') || ''
        )
      : [];
  }

  test('lays the same preview cards in the same lane order on both tabs (UI-5cmo §3.3)', async () => {
    const { placementPairKey } =
      await import('../../../server/placement/wire.js');
    const key = placementPairKey('C-1', 'Q-1');
    const { worker, monitor } = await drawBothTabs(undefined, {
      serial_lanes: [{ id: 's1', entries: [] }],
      placement_status: {
        'C-1': { state: 'ready', done: 1, total: 1 },
        'C-2': { state: 'ready', done: 1, total: 1 }
      },
      placement_relations: {
        [key]: {
          a: 'C-1',
          b: 'Q-1',
          relation: 'conflict',
          source: 'jev',
          confidence: 0.95,
          jev_choice: 'conflict',
          judged_at: NOW - HOUR
        }
      }
    });

    press(worker, '.worker-plan__open');
    press(monitor, '.mon-plan__open');

    const lanes = [
      [
        '[data-drop="parallel"]',
        `[data-drop="parallel"][data-root-dir="${WS}"]`
      ],
      [
        '[data-drop="repo-serial"][data-lane-id="s1"]',
        `[data-drop="repo-serial"][data-root-dir="${WS}"][data-lane-id="s1"]`
      ]
    ];
    const worker_lanes = lanes.map(([selector]) =>
      laneSequence(worker, selector)
    );
    expect(worker_lanes).toEqual([
      ['R-1', 'S-1', 'Q-1', 'E-1', 'preview:C-2', 'preview:C-3'],
      ['preview:C-1']
    ]);
    expect(
      lanes.map(([, selector]) => laneSequence(monitor, selector))
    ).toEqual(worker_lanes);
  });

  test('keeps card recommendations available alongside repository controls', async () => {
    const { monitor } = await drawBothTabs(undefined, placementPatch());

    press(monitor, '.mon-plan__open');

    expect(
      monitor.querySelector(`.mon-plan__head[data-root-dir="${WS}"]`)
    ).not.toBeNull();
    expect(monitor.querySelector('.worker-card__recommend')).not.toBeNull();
  });
});

describe('session-inquiry row parity between the Worker and Monitor tabs (UI-gske §3.4)', () => {
  const ID = 'si-0123456789ab';

  /** @returns {Record<string, any>} */
  function inquiryPatch() {
    return {
      session_inquiries: {
        [ID]: {
          id: ID,
          repo: WS,
          ref: 'refs/set-aside/main/sync-1',
          session_id: '11111111-2222-4333-8444-555555555555',
          runner: 'claude',
          cwd: WS,
          summary: '보관한 묶음을 다시 적용할까요?',
          bundles: [{ title: '설정 변경', paths: ['a.js'], reason: '충돌' }],
          related_beads: ['C-1'],
          state: 'waiting',
          created_at: NOW - HOUR,
          updated_at: NOW - HOUR,
          notified_at: NOW - HOUR,
          auto_resume_consumed: [],
          liveness: { state: 'dead', at: NOW - 60 * 1000, tmux: null },
          closed_reason: null,
          note: null
        }
      }
    };
  }

  /**
   * Open the 저장소 작업 drawer of the fixture repository on both tabs: the
   * Worker strip and the Monitor `⚠ N` badge.
   *
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  async function openBothDrawers() {
    vi.mocked(workerAttached).mockReturnValue(true);
    const mounts = await drawBothTabs(undefined, inquiryPatch());
    /** @type {HTMLElement} */ (
      mounts.worker.querySelector('.worker-repo-strip')
    ).click();
    /** @type {HTMLElement} */ (
      mounts.monitor.querySelector('[data-act="repo-ops"]')
    ).click();
    return mounts;
  }

  afterEach(() => {
    vi.mocked(workerAttached).mockImplementation(() => false);
  });

  test('targets the same repository from both automatic resolution controls', async () => {
    const { worker, monitor } = await openBothDrawers();

    for (const mount of [worker, monitor]) {
      const input = /** @type {HTMLInputElement} */ (
        mount.querySelector(
          '.worker-repo-drawer [data-seam="repo-ops-auto-resolve"]'
        )
      );
      input.click();
    }

    for (const send of [workerTransport, monitorTransport]) {
      expect(send).toHaveBeenCalledWith(
        'worker-queue-set-repo-ops-auto-resolve',
        { root_dir: WS, expected_revision: 7, queue_actions: 1, enabled: true }
      );
    }
  });

  test('draws the same drawer row on both tabs', async () => {
    const { worker, monitor } = await openBothDrawers();

    const rows = [worker, monitor].map((mount) =>
      mount.querySelector(`li[data-inquiry-id="${ID}"]`)
    );

    expect(rows[0]).not.toBeNull();
    expect(partsOf(/** @type {HTMLElement} */ (rows[1]))).toEqual(
      partsOf(/** @type {HTMLElement} */ (rows[0]))
    );
    expect(
      rows[0]?.querySelector('.worker-session-inquiry__resolve')?.textContent
    ).toContain('이어하기');
  });

  test('counts the open row in the same unresolved number on both tabs', async () => {
    vi.mocked(workerAttached).mockReturnValue(true);
    const { worker, monitor } = await drawBothTabs(undefined, inquiryPatch());

    const worker_count = (
      worker.querySelector('.worker-repo-strip__badge')?.textContent || ''
    ).replace(/\D+/g, '');
    const monitor_count = (
      monitor.querySelector('[data-act="repo-ops"]')?.textContent || ''
    ).replace(/\D+/g, '');

    expect(worker_count).toBe('2');
    expect(monitor_count).toBe(worker_count);
  });

  test('opens the drawer at the row from the 막힘 chip entry on both tabs', async () => {
    vi.mocked(workerAttached).mockReturnValue(true);
    const { worker, monitor } = await drawBothTabs(undefined, inquiryPatch());
    HTMLElement.prototype.scrollIntoView = vi.fn();

    for (const mount of [worker, monitor]) {
      const entry = Array.from(
        mount.querySelectorAll('.wait-summary__item')
      ).find((item) => (item.textContent || '').includes('보관 main/sync-1'));
      /** @type {HTMLElement} */ (entry).click();
    }

    for (const mount of [worker, monitor]) {
      expect(
        mount
          .querySelector(`li[data-inquiry-id="${ID}"]`)
          ?.classList.contains('wait-reason--highlight')
      ).toBe(true);
    }
  });

  test('names the 막힘 chip entry by its ref on both tabs', async () => {
    vi.mocked(workerAttached).mockReturnValue(true);
    const { worker, monitor } = await drawBothTabs(undefined, inquiryPatch());

    const entries = [worker, monitor].map((mount) =>
      Array.from(mount.querySelectorAll('.wait-summary__item'))
        .map((item) => (item.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((text) => text.includes('보관 main/sync-1'))
    );

    expect(entries[0]).toHaveLength(1);
    expect(entries[1]).toEqual(entries[0]);
  });
});

describe('session-lane card parity between the Worker and Monitor tabs (UI-lbm5 §4.6)', () => {
  /**
   * 세션 레인의 여섯 모양: 후보 둘(ineligible·세션 실행 선택), 대기 하나, 실행 중
   * 하나, PR 대기 하나(ineligible + 복잡·영역), 완료 하나(세션 실행 선택).
   */
  const LANE_BEADS = ['L-1', 'L-2', 'L-3', 'L-4', 'L-5', 'L-6'];

  /**
   * Draw both tabs with the four session-lane beads laid over the fixture.
   *
   * @param {string} [provider]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  /**
   * @param {string} [provider]
   * @param {import('../../../server/worker/startup-wait.js').StartupWait|null} [startup_wait]
   * @param {boolean} [held]
   */
  async function drawSessionLane(
    provider = 'claude',
    startup_wait = null,
    held = false
  ) {
    fixture.extra_rows = [
      row('L-1', { labels: ['worker-ineligible'] }),
      row('L-2', {
        labels: ['session-preferred'],
        metadata: {
          route: 'quick_fix',
          session_preferred_reason: 'external_roundtrip',
          exec_lane: 'session'
        }
      }),
      row('L-3', { labels: ['worker-ineligible'] }),
      row('L-4', { status: 'in_progress', labels: ['worker-ineligible'] }),
      row('L-5', {
        status: 'resolved',
        labels: ['worker-ineligible', 'complex', 'frontend'],
        metadata: { route: 'quick_fix', complex_reason: 'hard_diagnosis' }
      }),
      row('L-6', {
        status: 'closed',
        closed_at: iso(NOW - 30 * 60 * 1000),
        labels: ['session-preferred'],
        metadata: {
          route: 'quick_fix',
          session_preferred_reason: 'user_feedback_loop',
          exec_lane: 'session'
        }
      })
    ];
    const raw = rawQueue();
    return drawBothTabs(undefined, {
      queue: [...raw.queue, { bead_id: 'L-3', added_at: NOW - HOUR }],
      pr_wait: [...raw.pr_wait, { bead_id: 'L-5', added_at: NOW - HOUR }],
      done: [...raw.done, { bead_id: 'L-6', added_at: NOW - 30 * 60 * 1000 }],
      attempts: {
        ...raw.attempts,
        // PR 대기·완료 행의 `세션` exec 칩 재료는 마지막 구현 attempt의 기록이다.
        'att-l5': makeAttempt({
          attempt_id: 'att-l5',
          bead_id: 'L-5',
          status: 'done',
          started_at: NOW - 3 * HOUR,
          finished_at: NOW - 2 * HOUR,
          exec: 'session'
        }),
        'att-l6': makeAttempt({
          attempt_id: 'att-l6',
          bead_id: 'L-6',
          status: 'done',
          started_at: NOW - 2 * HOUR,
          finished_at: NOW - HOUR,
          exec: 'session'
        }),
        'att-l4': makeAttempt({
          attempt_id: 'att-l4',
          bead_id: 'L-4',
          repo: WS,
          status: 'running',
          started_at: NOW - 20 * 60 * 1000,
          session_id: '22222222-3333-4444-8555-666666666666',
          runner: provider,
          exec: 'session',
          ...(held
            ? {
                transport: 'hub',
                hub_phase: 'live',
                continuity: {
                  phase: 'conversation',
                  disposition: 'hold',
                  slot: false
                }
              }
            : {}),
          interactive: {
            pane_id: '%7',
            tmux_session: 'bdui-inquiry',
            tmux_window: 'L-4'
          }
        })
      },
      interactive_sessions: {
        'L-4:session_lane': {
          bead_id: 'L-4',
          kind: 'session_lane',
          provider,
          pane_id: '%7',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'L-4',
          launched_at: NOW - 20 * 60 * 1000,
          state: 'live',
          settled_at: null,
          session_id: '22222222-3333-4444-8555-666666666666',
          attempt_id: 'att-l4',
          turn_state: 'idle',
          turn_state_since: NOW - 5 * 60 * 1000,
          last_message: {
            text: '어느 쪽으로 갈까요?',
            at: NOW - 5 * 60 * 1000
          },
          conversation: {
            processed_message_at: NOW - 5 * 60 * 1000,
            result: null
          },
          ...(startup_wait ? { startup_wait } : {})
        }
      }
    });
  }

  test('hold-reentry offers the same session action on both held cards', async () => {
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(375);
    teardown.push(() => width.mockRestore());
    const { worker, monitor } = await drawSessionLane('codex', null, true);

    const cards = [worker, monitor].map((tab) => cardsByBead(tab).get('L-4'));

    for (const card of cards) {
      expect(
        card?.querySelectorAll('.rtile__foot .op-btn.rtile__resolve:enabled')
      ).toHaveLength(1);
      expect(card?.querySelector('.rtile__handoff:enabled')).toBeNull();
      expect(card?.textContent).toContain('보류');
    }
  });

  test('draws the same chips, badges and buttons on every session-lane card', async () => {
    const { worker, monitor } = await drawSessionLane();

    const worker_cards = cardsByBead(worker);
    const monitor_cards = cardsByBead(monitor);

    expect(partsByBead(monitor_cards, LANE_BEADS)).toEqual(
      partsByBead(worker_cards, LANE_BEADS)
    );
  });

  test('draws the ineligible and 세션 실행 chips on both candidate cards', async () => {
    const { worker, monitor } = await drawSessionLane();

    const texts = [worker, monitor].map((mount) => {
      const cards = cardsByBead(mount);
      return [
        cards.get('L-1')?.textContent || '',
        cards.get('L-2')?.querySelector('[aria-pressed="true"]')?.textContent ||
          ''
      ].map((text) => text.replace(/\s+/g, ' ').trim());
    });

    for (const [l1, l2] of texts) {
      expect(l1).toContain('worker-ineligible');
      expect(l2).toContain('세션 실행');
    }
  });

  test('draws the 세션 exec chip on the waiting and running cards of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane();

    const chips = [worker, monitor].map((mount) =>
      ['L-3', 'L-4'].map((id) =>
        Array.from(
          cardsByBead(mount).get(id)?.querySelectorAll('[class*="chip"]') || []
        ).some((chip) => (chip.textContent || '').trim() === '세션')
      )
    );

    expect(chips).toEqual([
      [true, true],
      [true, true]
    ]);
  });

  test('draws the 세션 exec chip on the PR-wait and done cards of both tabs (UI-refs §4.4)', async () => {
    const { worker, monitor } = await drawSessionLane();

    const chips = [worker, monitor].map((mount) =>
      ['L-5', 'L-6'].map((id) =>
        Array.from(
          cardsByBead(mount).get(id)?.querySelectorAll('.exec-chip--session') ||
            []
        ).map((chip) => (chip.textContent || '').trim())
      )
    );

    expect(chips).toEqual([
      [['세션'], ['세션']],
      [['세션'], ['세션']]
    ]);
  });

  test('draws the slot-1 attribute chips on the waiting, running, PR-wait and done cards of both tabs (UI-refs §4.1)', async () => {
    const unrated = installation ? ['미판정'] : [];
    const { worker, monitor } = await drawSessionLane();

    const attrs = [worker, monitor].map((mount) =>
      ['L-3', 'L-4', 'L-5', 'L-6'].map((id) =>
        Array.from(
          cardsByBead(mount)
            .get(id)
            ?.querySelectorAll(
              ':is(.worker-mini__head, .worker-mini__row1, .rtile__hd-main) > .worker-attrs > *'
            ) || []
        ).map((chip) => (chip.textContent || '').trim())
      )
    );

    expect(attrs[0]).toEqual([
      ['worker-ineligible', ...unrated],
      ['worker-ineligible', ...unrated],
      ['worker-ineligible', '복잡', 'frontend'],
      ['세션 실행']
    ]);
    expect(attrs[1]).toEqual(attrs[0]);
  });

  test('stands ▤ 세션 on the running session-lane tile of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane();

    const labels = [worker, monitor].map((mount) =>
      Array.from(
        cardsByBead(mount).get('L-4')?.querySelectorAll('button') || []
      )
        .map((button) => (button.textContent || '').trim())
        .filter((text) => text.includes('세션'))
    );

    expect(labels[0]).toEqual(['▤ 세션']);
    expect(labels[1]).toEqual(labels[0]);
    for (const mount of [worker, monitor]) {
      const tile = cardsByBead(mount).get('L-4');
      expect(
        tile?.querySelectorAll('.rtile__foot .rtile__resolve')
      ).toHaveLength(1);
      expect(tile?.querySelector('.worker-actions')).toBeNull();
    }
  });

  test.each(['claude', 'codex'])(
    'opens the %s session-lane transcript from both tabs',
    async (provider) => {
      const { worker, monitor } = await drawSessionLane(provider);
      workerTransport.mockClear();
      monitorTransport.mockClear();

      for (const mount of [worker, monitor]) {
        const button = /** @type {HTMLElement|null} */ (
          cardsByBead(mount).get('L-4')?.querySelector('.rtile__session') ||
            null
        );
        expect(button).not.toBeNull();
        button?.click();
      }

      const session_id = '22222222-3333-4444-8555-666666666666';
      for (const transport of [workerTransport, monitorTransport]) {
        expect(transport).toHaveBeenCalledWith(
          'subscribe-session-log',
          expect.objectContaining({
            attempt_id: `session:${provider}:${session_id}`,
            session_ref: { bead_id: 'L-4', provider, session_id },
            ...(transport === monitorTransport ? { root_dir: WS } : {})
          })
        );
        expect(transport).not.toHaveBeenCalledWith(
          'worker-resolve-in-session',
          expect.anything()
        );
      }
    }
  );

  test('draws the same conversation-state line on the running tile of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane();

    const lines = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount)
          .get('L-4')
          ?.querySelector('.rtile__activity--session-lane')?.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
    );

    expect(lines[0]).toContain('확인 필요 · 어느 쪽으로 갈까요?');
    expect(lines[1]).toBe(lines[0]);
  });

  test('draws the same startup wait line on the running tile of both tabs', async () => {
    const { worker, monitor } = await drawSessionLane('codex', {
      kind: 'hooks',
      fingerprint: 'fp-hooks',
      since: NOW - 6 * 60 * 1000,
      notified_at: null
    });

    const lines = [worker, monitor].map((mount) =>
      (
        cardsByBead(mount)
          .get('L-4')
          ?.querySelector('.rtile__activity--session-lane')?.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
    );

    expect(lines[0]).toContain('시작 화면 대기 · 훅 확인');
    expect(lines[1]).toBe(lines[0]);
  });
});

describe('conversation startup wait parity between the Worker and Monitor tabs (UI-e5cq §3.5)', () => {
  /** K-1's live inquiry window still on a login screen. */
  function startupWaitPatch() {
    return {
      interactive_sessions: {
        'K-1:inquiry': {
          bead_id: 'K-1',
          kind: 'inquiry',
          provider: 'claude',
          pane_id: '%9',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'K-1',
          launched_at: NOW - 10 * 60 * 1000,
          state: 'live',
          settled_at: null,
          session_id: 'sid-k1',
          attempt_id: 'att-k1',
          startup_wait: {
            kind: 'login',
            fingerprint: 'fp-login',
            since: NOW - 6 * 60 * 1000,
            notified_at: null
          }
        }
      }
    };
  }

  test('draws the same startup wait badge tail and title on the K-1 card of both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(
      undefined,
      startupWaitPatch(),
      undefined,
      ['K-1']
    );

    const badges = [worker, monitor].map((mount) => {
      const badge = /** @type {HTMLElement|null|undefined} */ (
        cardsByBead(mount)
          .get('K-1')
          ?.querySelector('.interactive-session-badge')
      );
      return {
        text: (badge?.textContent || '').replace(/\s+/g, ' ').trim(),
        title: badge?.title || ''
      };
    });

    expect(badges[0].text).toContain('시작 화면 대기');
    expect(badges[0].title).toContain('시작 화면 대기 · 로그인');
    expect(badges[1]).toEqual(badges[0]);
  });

  test('draws the same K-1 card with a startup wait on both tabs', async () => {
    const { worker, monitor } = await drawBothTabs(
      undefined,
      startupWaitPatch(),
      undefined,
      ['K-1']
    );

    const parts = [worker, monitor].map((mount) =>
      partsOf(/** @type {HTMLElement} */ (cardsByBead(mount).get('K-1')))
    );

    expect(parts[1]).toEqual(parts[0]);
  });
});

describe('takeover handback card parity between the Worker and Monitor tabs (UI-3713 §3.3)', () => {
  /**
   * K-1's parked attempt after its 멈춤 conversation ended in
   * `이 대화에서 마무리`: still live, or with its window closed, and the
   * server's handback flag either way.
   *
   * @param {'live'|'closed'} window_state
   * @param {boolean} handback_allowed
   * @returns {Record<string, any>}
   */
  function takeoverPatch(window_state, handback_allowed) {
    const attempts = rawQueue().attempts;
    const flag = handback_allowed ? { handback_allowed: true } : {};
    if (window_state === 'closed') {
      const parked = attempts['att-k1'];
      return {
        attempts: {
          ...attempts,
          'att-k1': {
            ...parked,
            cause_detail: {
              ...parked.cause_detail,
              conversation: {
                launched_at: NOW - HOUR,
                ended_at: NOW - HOUR / 2,
                ended_by: 'takeover',
                refusal: null,
                ...flag
              }
            }
          }
        }
      };
    }
    return {
      interactive_sessions: {
        'K-1:inquiry': {
          bead_id: 'K-1',
          kind: 'inquiry',
          provider: 'claude',
          pane_id: '%9',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'K-1',
          launched_at: NOW - HOUR,
          state: 'live',
          settled_at: null,
          session_id: 'sid-k1',
          attempt_id: 'att-k1',
          turn_state: 'idle',
          turn_state_since: NOW - HOUR / 2,
          last_message: {
            text: '이 대화에서 마무리 · 여기서 끝까지 한다',
            at: NOW - HOUR / 2
          },
          conversation: {
            stop: 'awaiting_user=spec_review',
            processed_message_at: NOW - HOUR / 2,
            result: {
              kind: 'takeover',
              line: '이 대화에서 마무리 · 여기서 끝까지 한다',
              at: NOW - HOUR / 2
            },
            handoff: null,
            ...flag
          }
        }
      }
    };
  }

  const CASES = [
    ['live', true],
    ['live', false],
    ['closed', true],
    ['closed', false]
  ];

  test.each(CASES)(
    'draws the same K-1 card on a %s takeover with handback_allowed %s on both tabs',
    async (window_state, handback_allowed) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        takeoverPatch(
          /** @type {'live'|'closed'} */ (window_state),
          /** @type {boolean} */ (handback_allowed)
        ),
        undefined,
        ['K-1']
      );

      const parts = [worker, monitor].map((mount) =>
        partsOf(/** @type {HTMLElement} */ (cardsByBead(mount).get('K-1')))
      );

      expect(parts[1]).toEqual(parts[0]);
    }
  );

  test.each(CASES)(
    'stands [Worker에 작업 재개 요청] on a %s takeover only when handback_allowed is %s',
    async (window_state, handback_allowed) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        takeoverPatch(
          /** @type {'live'|'closed'} */ (window_state),
          /** @type {boolean} */ (handback_allowed)
        ),
        undefined,
        ['K-1']
      );

      const present = [worker, monitor].map(
        (mount) =>
          cardsByBead(mount)
            .get('K-1')
            ?.querySelector('.worker-mini__handoff, .rtile__handoff') != null
      );

      expect(present).toEqual([handback_allowed, handback_allowed]);
    }
  );
});

describe('takeover handback on failure and external cards (UI-3713 §3.3)', () => {
  /**
   * One live takeover conversation of `kind` on `bead_id` with the server's
   * handback flag; neither kind carries an attempt.
   *
   * @param {string} bead_id
   * @param {'resolve'|'external_resume'} kind
   * @param {boolean} handback_allowed
   * @returns {Record<string, any>}
   */
  function liveTakeoverPatch(bead_id, kind, handback_allowed) {
    return {
      interactive_sessions: {
        [`${bead_id}:${kind}`]: {
          bead_id,
          kind,
          provider: 'claude',
          pane_id: '%9',
          tmux_session: 'bdui-inquiry',
          tmux_window: bead_id,
          launched_at: NOW - HOUR,
          state: 'live',
          settled_at: null,
          session_id: `sid-${bead_id}`,
          attempt_id: null,
          turn_state: 'idle',
          turn_state_since: NOW - HOUR / 2,
          last_message: {
            text: '이 대화에서 마무리 · 여기서 끝까지 한다',
            at: NOW - HOUR / 2
          },
          conversation: {
            stop:
              kind === 'resolve' ? '실패 정리 중단 · boom' : '외부 작업 완료 w',
            processed_message_at: NOW - HOUR / 2,
            result: {
              kind: 'takeover',
              line: '이 대화에서 마무리 · 여기서 끝까지 한다',
              at: NOW - HOUR / 2
            },
            handoff: null,
            ...(handback_allowed ? { handback_allowed: true } : {})
          }
        }
      }
    };
  }

  const cleanup_retry_hint = '대화 창을 닫으면 [정리 재시도]가 다시 나옵니다.';

  test('shows one cleanup retry hint on each tab during a live failure takeover', async () => {
    const patch = liveTakeoverPatch('W-2', 'resolve', false);

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    expect(
      [worker, monitor].map(
        (mount) =>
          (cardsByBead(mount).get('W-2')?.textContent ?? '').split(
            cleanup_retry_hint
          ).length - 1
      )
    ).toEqual([1, 1]);
  });

  test('clears the cleanup retry hint on both tabs after the window closes', async () => {
    const patch = { interactive_sessions: {} };

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    expect(
      [worker, monitor].map((mount) =>
        cardsByBead(mount).get('W-2')?.textContent?.includes(cleanup_retry_hint)
      )
    ).toEqual([false, false]);
  });

  test('restores cleanup retry on both tabs after the window closes', async () => {
    const patch = { interactive_sessions: {} };

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    expect(
      [worker, monitor].map((mount) =>
        cardsByBead(mount)
          .get('W-2')
          ?.querySelector('.worker-mini__merge')
          ?.textContent?.trim()
      )
    ).toEqual(['정리 재시도', '정리 재시도']);
  });

  test.each([
    ['W-2', 'resolve', true],
    ['W-2', 'resolve', false],
    ['E-1', 'external_resume', true],
    ['E-1', 'external_resume', false]
  ])(
    'stands [Worker에 작업 재개 요청] on the %s card with a live %s takeover only when handback_allowed is %s',
    async (bead_id, kind, handback_allowed) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        liveTakeoverPatch(
          /** @type {string} */ (bead_id),
          /** @type {'resolve'|'external_resume'} */ (kind),
          /** @type {boolean} */ (handback_allowed)
        )
      );

      const present = [worker, monitor].map(
        (mount) =>
          cardsByBead(mount)
            .get(/** @type {string} */ (bead_id))
            ?.querySelector('.worker-mini__handoff, .rtile__handoff') != null
      );

      expect(present).toEqual([handback_allowed, handback_allowed]);
    }
  );

  test.each([
    ['W-2', 'resolve'],
    ['E-1', 'external_resume']
  ])(
    'draws the same %s card with a live %s takeover marked handback_allowed on both tabs',
    async (bead_id, kind) => {
      const { worker, monitor } = await drawBothTabs(
        undefined,
        liveTakeoverPatch(
          /** @type {string} */ (bead_id),
          /** @type {'resolve'|'external_resume'} */ (kind),
          true
        )
      );

      const parts = [worker, monitor].map((mount) =>
        partsOf(
          /** @type {HTMLElement} */ (
            cardsByBead(mount).get(/** @type {string} */ (bead_id))
          )
        )
      );

      expect(parts[1]).toEqual(parts[0]);
    }
  );
});

describe('direct session tile finish button parity between the Worker and Monitor tabs (UI-lxxf §3.4)', () => {
  const SESSION_ID = '33333333-4444-4555-8666-777777777777';

  /**
   * Draw both tabs with one direct session Bead whose claude transcript sits
   * in a stubbed home directory, so the `session_ref` reads as local.
   *
   * A contrast Bead `FN-2` with the same `session_ref` and no patch is drawn
   * next to it when `with_contrast` is true.
   *
   * @param {string} metadata_session_ref
   * @param {Record<string, unknown>} [metadata_patch]
   * @param {boolean} [with_contrast]
   * @returns {Promise<{ worker: HTMLElement, monitor: HTMLElement }>}
   */
  async function drawDirectSession(
    metadata_session_ref,
    metadata_patch = {},
    with_contrast = false
  ) {
    const home = path.join(tmp_root, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), {
      recursive: true
    });
    fs.writeFileSync(
      path.join(home, '.claude', 'projects', 'p', `${SESSION_ID}.jsonl`),
      '{"type":"user"}\n'
    );
    vi.stubEnv('HOME', home);
    fixture.extra_rows = [
      row('FN-1', {
        status: 'in_progress',
        metadata: {
          route: 'quick_fix',
          session_ref: metadata_session_ref,
          ...metadata_patch
        }
      }),
      ...(with_contrast
        ? [
            row('FN-2', {
              status: 'in_progress',
              metadata: {
                route: 'quick_fix',
                session_ref: metadata_session_ref
              }
            })
          ]
        : [])
    ];
    return drawBothTabs();
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('draws the same enabled finish button in slot 6 of both tabs', async () => {
    const { worker, monitor } = await drawDirectSession(
      `claude:${SESSION_ID}@host`
    );

    const cards = [worker, monitor].map(
      (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get('FN-1'))
    );
    const buttons = cards.map((card) =>
      card.querySelector('.rtile__foot .rtile__finish')
    );

    expect(buttons[0]).not.toBeNull();
    expect(buttons[1]).not.toBeNull();
    expect(buttons[0]?.hasAttribute('disabled')).toBe(false);
    expect(buttons[0]?.textContent?.trim()).toBe('마무리');
    expect(partsOf(cards[1])).toEqual(partsOf(cards[0]));
  });

  test('draws the same disabled 마무리 중 button on both tabs after a send', async () => {
    SESSION_FINISH_SENT.remember(
      WS,
      'FN-1',
      new Date(NOW - 2 * 60_000).toISOString()
    );

    const { worker, monitor } = await drawDirectSession(
      `claude:${SESSION_ID}@host`
    );

    const cards = [worker, monitor].map(
      (mount) => /** @type {HTMLElement} */ (cardsByBead(mount).get('FN-1'))
    );
    const buttons = cards.map((card) =>
      card.querySelector('.rtile__foot .rtile__finish')
    );
    expect(buttons[0]?.hasAttribute('disabled')).toBe(true);
    expect(buttons[0]?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '마무리 중 · 2m 00s'
    );
    expect(partsOf(cards[1])).toEqual(partsOf(cards[0]));
  });

  test('draws the finish button only on the tile without an external wait key on both tabs', async () => {
    const { worker, monitor } = await drawDirectSession(
      `claude:${SESSION_ID}@host`,
      { external_wait: 'job-1' },
      true
    );

    const present = [worker, monitor].map((mount) => [
      cardsByBead(mount).get('FN-1')?.querySelector('.rtile__finish') != null,
      cardsByBead(mount).get('FN-2')?.querySelector('.rtile__finish') != null
    ]);

    expect(present).toEqual([
      [false, true],
      [false, true]
    ]);
  });
});

test.each([false, true])(
  'omits manual defer on running and direct session tiles in both tabs (mobile=%s)',
  async (mobile) => {
    vi.stubGlobal('matchMedia', () => ({
      matches: mobile,
      addEventListener() {},
      removeEventListener() {}
    }));
    teardown.push(() => vi.unstubAllGlobals());
    const session_ref = 'claude:current@host';
    fixture.extra_rows = [
      row('HW-1', {
        status: 'in_progress',
        metadata: { route: 'quick_fix', session_ref }
      })
    ];
    const owner = { execution_generation: '42', origin_status: 'in_progress' };

    const { worker, monitor } = await drawBothTabs(undefined, {
      human_wait: {
        owners: { 'att-r1': { ...owner, attempt_id: 'att-r1' } },
        sessions: { 'HW-1': { ...owner, session_ref } }
      }
    });

    for (const mount of [worker, monitor]) {
      for (const id of ['R-1', 'HW-1']) {
        const tile = mount.querySelector(`.rtile[data-bead-id="${id}"]`);
        expect(tile).not.toBeNull();
        expect(tile?.textContent).not.toContain('보류로 전환');
      }
    }
  }
);

test.each([
  ['fact', '사실 대기', '배포 로그에 성공 결과가 생길 때'],
  ['response', '응답 대기', '담당 기관 회신 대기']
])(
  'draws a %s wait on both deferred shelves',
  async (wait_kind, badge, reason) => {
    const patch = {
      human_wait: {
        records: {
          'F-1': {
            request_id: 'wait-1',
            stage: 'confirmed',
            wait_kind,
            reason,
            check_date: '2026-09-30',
            check_timezone: 'Asia/Seoul'
          }
        }
      }
    };

    const { worker, monitor } = await drawBothTabs(undefined, patch);

    for (const mount of [worker, monitor]) {
      const card = mount.querySelector(
        '.worker-deferred .worker-card[data-bead-id="F-1"]'
      );
      expect(
        card?.querySelector('.worker-card__wait-kind')?.textContent?.trim()
      ).toBe(badge);
      expect(card?.textContent).toContain(reason);
      expect(card?.textContent).toContain('확인할 때');
      expect(
        card?.querySelector(
          '.worker-card__foot .op-btn[data-human-wait-op="revive"]'
        )
      ).not.toBeNull();
    }
  }
);

describe('slot-released wait parity (UI-h75o)', () => {
  test('draws the same waiting tile on both tabs', async () => {
    const raw = rawQueue();
    const { worker, monitor } = await drawBothTabs(undefined, {
      interactive_sessions: {
        'R-1:session_lane': {
          bead_id: 'R-1',
          kind: 'session_lane',
          provider: 'claude',
          attempt_id: 'att-r1',
          state: 'live',
          settled_at: null
        }
      },
      attempts: {
        ...raw.attempts,
        'att-r1': {
          ...raw.attempts['att-r1'],
          transport: 'hub',
          hub_phase: 'live',
          continuity: { phase: 'waiting', slot: false, reason: 'prerequisite' }
        }
      }
    });

    const [worker_tile, monitor_tile] = [worker, monitor].map((tab) => {
      const card = /** @type {HTMLElement} */ (cardsByBead(tab).get('R-1'));
      return {
        parts: partsOf(card),
        grey: card.classList.contains('rtile--held'),
        withdraw: card.querySelector('.rtile__withdraw') !== null,
        clock: card.querySelector('.rtile__elapsed')?.textContent?.trim(),
        reason: card.querySelector('.ui-notice')?.textContent?.trim(),
        accent: card.querySelector('.rtile__accent') !== null
      };
    });

    expect(worker_tile).toMatchObject({
      grey: true,
      withdraw: true,
      clock: '대기 중',
      reason: '선행 작업 대기',
      accent: false
    });
    expect(monitor_tile).toEqual(worker_tile);
  });
});

describe('stopped Worker parity (UI-npf7)', () => {
  /**
   * Both tabs with R-1 stopped in its open window and K-1 in a closed one.
   *
   * @param {Record<string, any>} [open]
   * @param {Record<string, any>} [closed]
   */
  function drawStops(open = {}, closed = {}) {
    const raw = rawQueue();
    return drawBothTabs(
      undefined,
      {
        attempts: {
          ...raw.attempts,
          'att-r1': {
            ...raw.attempts['att-r1'],
            transport: 'hub',
            hub_phase: 'live',
            continuity: {
              phase: 'waiting',
              slot: false,
              reason: 'authority',
              wait: 'authority',
              stop_id: 'stop-open',
              ...open
            }
          },
          'att-k1': makeAttempt({
            attempt_id: 'att-k1',
            bead_id: 'K-1',
            status: 'waiting',
            session_id: 'sid-k1',
            started_at: NOW - 3 * HOUR,
            finished_at: NOW - 2 * HOUR,
            cause: 'session_recovery_wait',
            cause_detail: {
              summary: '대기 · recovery:authority',
              recovery: {
                classification: 'session_recovery_wait',
                disposition: 'wait',
                reason: 'authority'
              }
            },
            ...closed
          })
        }
      },
      undefined,
      ['K-1']
    );
  }

  /**
   * @param {HTMLElement} tab
   * @param {string} id
   */
  function card(tab, id) {
    return /** @type {HTMLElement} */ (cardsByBead(tab).get(id));
  }

  test('draws the same open and closed stops on both tabs', async () => {
    const { worker, monitor } = await drawStops();

    const [worker_cards, monitor_cards] = [worker, monitor].map((tab) => ({
      parts: partsByBead(cardsByBead(tab), ['R-1', 'K-1']),
      open: card(tab, 'R-1').querySelector('.ui-notice')?.textContent,
      closed: card(tab, 'K-1').querySelector('.wait-reason__headline')
        ?.textContent
    }));

    expect(worker_cards).toEqual(monitor_cards);
    expect(worker_cards.open).toBe(
      '승인 범위 밖의 허락이 필요해 멈춤 · 재개하면 막힌 곳부터 다시 확인'
    );
    expect(worker_cards.closed?.trim()).toBe(worker_cards.open);
  });

  test('gives each stop one Worker exit on both tabs', async () => {
    const { worker, monitor } = await drawStops();

    const exits = [worker, monitor].map((tab) =>
      ['R-1', 'K-1'].map((id) =>
        Array.from(
          card(tab, id).querySelectorAll(
            '.rtile__resume:enabled, .rtile__handoff:enabled'
          )
        ).map((button) => button.textContent?.trim())
      )
    );

    expect(exits).toEqual([
      [['▶ 재개'], ['Worker에 작업 재개 요청']],
      [['▶ 재개'], ['Worker에 작업 재개 요청']]
    ]);
  });

  test.each([
    ['past_failure_line', '실패 · 권한 없음'],
    ['environment_line', '환경 · command not found']
  ])(
    'gives a window closed on %s its Worker exit on both tabs',
    async (classification, summary) => {
      const { worker, monitor } = await drawStops(
        {},
        {
          cause_detail: {
            summary,
            recovery: {
              classification,
              disposition: 'wait',
              reason: 'unclassified'
            }
          }
        }
      );

      const exits = [worker, monitor].map((tab) =>
        card(tab, 'K-1').querySelector('.rtile__handoff:enabled')
      );

      expect(exits.map((exit) => exit?.textContent?.trim())).toEqual([
        'Worker에 작업 재개 요청',
        'Worker에 작업 재개 요청'
      ]);
    }
  );

  /**
   * Press one exit, write `text` in the dialog, and read what was sent.
   *
   * @param {HTMLElement} tab
   * @param {typeof workerTransport} transport
   * @param {string} id
   * @param {string} text
   */
  async function resume(tab, transport, id, text) {
    /** @type {HTMLButtonElement} */ (
      card(tab, id).querySelector('.rtile__resume, .rtile__handoff')
    ).click();
    const dialog = /** @type {HTMLElement} */ (
      document.querySelector('.resume-instructions-dialog')
    );
    const notice = dialog.textContent || '';
    dialog.querySelectorAll('button')[1].click();
    const input = /** @type {HTMLTextAreaElement} */ (
      dialog.querySelector('textarea')
    );
    input.value = text;
    input.dispatchEvent(new Event('input'));
    /** @type {HTMLButtonElement} */ (
      dialog.querySelector('.op-btn--primary')
    ).click();
    const calls = () =>
      /** @type {any[][]} */ (transport.mock.calls).filter(
        ([type]) => type === 'worker-attempt-resume'
      );
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
    return { notice, payload: calls()[0][1] };
  }

  test.each([
    ['R-1', 'att-r1', 'stop-open'],
    ['K-1', 'att-k1', 'att-k1']
  ])(
    'sends the text written for the authority stop of %s as its permission from both tabs',
    async (id, attempt_id, stop_id) => {
      const { worker, monitor } = await drawStops();

      const sent = [
        await resume(worker, workerTransport, id, 'push 해도 됩니다'),
        await resume(
          monitor,
          /** @type {any} */ (monitorTransport),
          id,
          'push 해도 됩니다'
        )
      ];

      for (const { notice, payload } of sent) {
        expect(notice).toContain('허락한 것으로 봅니다');
        expect(payload).toMatchObject({
          attempt_id,
          stop_id,
          grant: 'push 해도 됩니다'
        });
        expect(payload).not.toHaveProperty('instructions');
      }
    }
  );

  test('sends the text of another stop as an instruction from both tabs', async () => {
    const { worker, monitor } = await drawStops({
      reason: 'credential',
      wait: 'credential'
    });

    const sent = [
      await resume(worker, workerTransport, 'R-1', '다시 로그인했습니다'),
      await resume(
        monitor,
        /** @type {any} */ (monitorTransport),
        'R-1',
        '다시 로그인했습니다'
      )
    ];

    for (const { notice, payload } of sent) {
      expect(notice).not.toContain('허락');
      expect(payload).toMatchObject({
        stop_id: 'stop-open',
        instructions: '다시 로그인했습니다'
      });
      expect(payload).not.toHaveProperty('grant');
    }
  });
});

test.each(['claude', 'codex', 'agy'])(
  'returns to the current direct %s conversation from either tab',
  async (provider) => {
    const { worker, monitor, queueStore, pipelineStore } = await drawBothTabs();
    const session_id = '33333333-4444-4555-8666-777777777777';
    const bead_id = 'FN-direct';
    const patch = {
      direct_session: { continue: [provider], finish: [provider] },
      session_active: [
        {
          bead_id,
          status: 'in_progress',
          session_refs: [
            {
              provider,
              current: true,
              session_id,
              locality: 'missing',
              host: 'host',
              index: 0
            }
          ]
        }
      ]
    };

    queueStore.setSnapshot({
      root_dir: WS,
      queue: { ...queueStore.get(), ...patch }
    });
    pipelineStore.set(
      [{ ...pipelineStore.get()?.[0], ...patch }],
      pipelineStore.getWorkspacesState()
    );

    for (const [root, send] of /** @type {const} */ ([
      [worker, workerTransport],
      [monitor, monitorTransport]
    ])) {
      const tile = cardsByBead(root).get(bead_id);
      const buttons = Array.from(
        tile?.querySelectorAll('.rtile__foot button:enabled') || []
      );
      expect(buttons.map((btn) => btn.textContent?.trim())).toEqual([
        '이어하기',
        '마무리'
      ]);
      /** @type {HTMLButtonElement} */ (buttons[0]).click();
      expect(send).toHaveBeenCalledWith('worker-session-continue', {
        bead_id,
        root_dir: WS,
        request_id: expect.any(String),
        session: { provider, session_id }
      });
      expect(send).not.toHaveBeenCalledWith(
        'worker-attempt-resume',
        expect.anything()
      );
      await Promise.resolve();
    }
  }
);

test('keeps one running-window return and its attempt on both tabs', async () => {
  const { worker, monitor, queueStore, pipelineStore } = await drawBothTabs();
  const attempts = /** @type {Record<string,any>} */ ({
    ...queueStore.get()?.attempts
  });
  attempts['att-r1'] = { ...attempts['att-r1'], session_return: 'focus' };

  queueStore.setSnapshot({
    root_dir: WS,
    queue: { ...queueStore.get(), attempts }
  });
  pipelineStore.set(
    [{ ...pipelineStore.get()?.[0], attempts }],
    pipelineStore.getWorkspacesState()
  );

  for (const [root, send] of /** @type {const} */ ([
    [worker, workerTransport],
    [monitor, monitorTransport]
  ])) {
    const tile = /** @type {HTMLElement} */ (cardsByBead(root).get('R-1'));
    const buttons = tile.querySelectorAll('.rtile__foot .rtile__resolve');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent?.trim()).toBe('이어하기');
    /** @type {HTMLButtonElement} */ (buttons[0]).click();
    expect(send).toHaveBeenCalledWith(
      'worker-resolve-in-session',
      expect.objectContaining({ bead_id: 'R-1', attempt_id: 'att-r1' })
    );
  }
});
