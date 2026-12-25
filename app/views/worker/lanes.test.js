import { html, render } from 'lit-html';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  formatClockLocal,
  formatTimestampLocal
} from '../../utils/relative-time.js';
import { chipPopoverTemplate } from '../chip-popover.js';
import {
  autoResumeRefusalBadge,
  providerHoldBadgeText
} from './gate-labels.js';
import { bindQueueGraceSource } from './lane-model.js';
import {
  JUDGEMENT_CHIP_KEYS,
  blockedSummary,
  blockedSummaryTemplate,
  candidateCard,
  discardAbandonConfirmationMessage,
  discardCompletionMessage,
  discardConfirmationMessage,
  discardFailureGuidance,
  discardPhaseLabel,
  discardProjection,
  discardReceiptTemplate,
  execChipsTemplate,
  externalWaitCardParts,
  formatClock,
  formatElapsed,
  interactiveSessionBadgesTemplate,
  interactiveSessionClosingTemplate,
  interactiveSessionDiscordTemplate,
  judgementPopoverContent,
  judgementPopoverOf,
  miniRow,
  nowPanel,
  paneTemplate,
  queueRowOps,
  quickFixLanded,
  quickFixReviewChipTemplate,
  repoOpsStripModel,
  reviewSessionRowState,
  routeChipTemplate,
  sessionLaneProgressTemplate,
  setChipPresetContext,
  shelveReplyToast,
  shelvedSectionTemplate,
  startNowButtonTemplate,
  sumAttemptWorkMs,
  summaryChipsTemplate,
  tokenChipTemplate,
  waitBody,
  waitDetailParts,
  waitReasonLines,
  waitStatusBadge
} from './lanes.js';
import { runningTile } from './running-grid.js';
import { SUMMARY_CHIPS } from './wait-vocabulary.js';

/** @type {HTMLElement} */
let mount;

test('renders the switch clock in the held badge and its existing detail popup', () => {
  const hold = {
    kind: /** @type {const} */ ('usage_limit'),
    detail: 'usage_limit',
    auto_switch: /** @type {const} */ ('none'),
    resets_at: 7_200_000,
    switch_ready_at: 3_600_000,
    switch_ready_account: 'recovered@example.com'
  };

  render(waitStatusBadge({ held_kind: 'provider_hold', hold }), mount);

  expect(
    mount.querySelector('.wait-verdict > summary')?.textContent?.trim()
  ).toBe(providerHoldBadgeText(hold));
  expect(mount.textContent).toContain('전환 예정 recovered@example.com');
});

/**
 * @param {Partial<import('./lane-model.js').InteractiveSessionView>} [patch]
 * @returns {import('./lane-model.js').InteractiveSessionView}
 */
function interactiveView(patch = {}) {
  return {
    key: 'UI-x1:resolve',
    kind: 'resolve',
    provider: 'claude',
    session_id: 'sid',
    mode: 'fork',
    source: 'attempt',
    fallback_reason: null,
    attempt_id: '1234567890',
    tmux_session: 'bdui-inquiry',
    tmux_window: 'resolve-UI-x1',
    state: 'live',
    settled_at: null,
    launched_at: 1,
    discord_url: null,
    closing: false,
    turn_state: null,
    turn_state_since: null,
    last_message: null,
    ...patch
  };
}

describe('session-lane startup wait line (UI-ahzh)', () => {
  const STARTED = 1_000_000;

  /**
   * @param {Partial<import('./lane-model.js').InteractiveSessionView>} [patch]
   */
  function laneView(patch = {}) {
    return interactiveView({
      key: 'UI-x1:session_lane',
      kind: 'session_lane',
      provider: 'codex',
      session_id: null,
      mode: 'fresh',
      turn_state: 'running',
      turn_state_since: STARTED,
      conversation: { processed_message_at: null, result: null },
      ...patch
    });
  }

  test('draws the startup wait word with its elapsed since the screen', () => {
    const view = laneView({
      startup_wait: {
        kind: 'hooks',
        fingerprint: 'fp',
        since: STARTED,
        notified_at: null
      }
    });

    render(sessionLaneProgressTemplate([view], STARTED + 6 * MINUTE), mount);

    expect(
      mount.querySelector('.rtile__activity--session-lane')?.textContent?.trim()
    ).toBe('▤ 시작 화면 대기 · 훅 확인 6분');
  });

  test('titles the startup wait line with where to choose', () => {
    const view = laneView({
      startup_wait: {
        kind: 'trust',
        fingerprint: 'fp',
        since: STARTED,
        notified_at: null
      }
    });

    render(sessionLaneProgressTemplate([view], STARTED + MINUTE), mount);

    expect(
      mount
        .querySelector('.rtile__activity--session-lane')
        ?.getAttribute('title')
    ).toBe('대화 세션 창에서 선택해야 세션이 시작됩니다');
  });

  test('draws the conversation word when there is no startup wait', () => {
    const view = laneView({ startup_wait: null });

    render(sessionLaneProgressTemplate([view], STARTED + 2 * MINUTE), mount);

    expect(
      mount.querySelector('.rtile__activity--session-lane')?.textContent?.trim()
    ).toBe('▤ 대화 중 2분');
  });

  test('draws nothing without a live session-lane window', () => {
    const view = laneView({
      state: 'exiting',
      closing: true,
      startup_wait: {
        kind: 'hooks',
        fingerprint: 'fp',
        since: STARTED,
        notified_at: null
      }
    });

    render(sessionLaneProgressTemplate([view], STARTED + MINUTE), mount);

    expect(mount.innerHTML.replace(/<!--.*?-->/g, '').trim()).toBe('');
  });

  test('draws the startup wait line of a claude session-lane window', () => {
    const view = laneView({
      provider: 'claude',
      startup_wait: {
        kind: 'chrome',
        fingerprint: 'fp',
        since: STARTED,
        notified_at: null
      }
    });

    render(sessionLaneProgressTemplate([view], STARTED + 3 * MINUTE), mount);

    expect(
      mount.querySelector('.rtile__activity--session-lane')?.textContent?.trim()
    ).toBe('▤ 시작 화면 대기 · Chrome 사용 제안 3분');
  });
});

describe('conversation badge startup wait tail (UI-e5cq)', () => {
  const STARTED = 1_000_000;
  const LOGIN_WAIT = {
    kind: /** @type {const} */ ('login'),
    fingerprint: 'fp',
    since: STARTED,
    notified_at: null
  };

  test.each(
    /** @type {const} */ ([
      'resolve',
      'inquiry',
      'external_resume',
      'spec_authoring'
    ])
  )('draws the startup wait tail on a %s badge', (kind) => {
    const view = interactiveView({
      kind,
      turn_state: 'running',
      turn_state_since: STARTED,
      startup_wait: LOGIN_WAIT
    });

    render(
      interactiveSessionBadgesTemplate([view], {
        bead_id: 'UI-x1',
        now: STARTED + 4 * MINUTE
      }),
      mount
    );

    expect(
      mount.querySelector('.interactive-session-badge')?.textContent?.trim()
    ).toBe('▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 시작 화면 대기 4분');
  });

  test('shows the startup wait ahead of a limited takeover conversation', () => {
    const view = interactiveView({
      turn_state: 'limit',
      conversation: {
        processed_message_at: STARTED,
        result: { kind: 'takeover' }
      },
      startup_wait: LOGIN_WAIT
    });

    render(
      interactiveSessionBadgesTemplate([view], {
        bead_id: 'UI-x1',
        now: STARTED + 4 * MINUTE
      }),
      mount
    );

    expect(
      mount.querySelector('.interactive-session-badge')?.textContent?.trim()
    ).toBe('▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 시작 화면 대기 4분');
  });

  test('names the startup screen in the badge title', () => {
    const view = interactiveView({ startup_wait: LOGIN_WAIT });

    render(
      interactiveSessionBadgesTemplate([view], {
        bead_id: 'UI-x1',
        now: STARTED + MINUTE
      }),
      mount
    );

    expect(
      /** @type {HTMLElement} */ (
        mount.querySelector('.interactive-session-badge')
      ).title
    ).toBe(
      '실패 · 시작 화면 대기 · 로그인 · fork · attempt 12345678 · bdui-inquiry:resolve-UI-x1'
    );
  });

  test('keeps the turn tail of a badge without a startup wait', () => {
    const view = interactiveView({
      turn_state: 'running',
      turn_state_since: STARTED,
      startup_wait: null
    });

    render(
      interactiveSessionBadgesTemplate([view], {
        bead_id: 'UI-x1',
        now: STARTED + 2 * MINUTE
      }),
      mount
    );

    expect(
      mount.querySelector('.interactive-session-badge')?.textContent?.trim()
    ).toBe('▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 작업 중 2분');
  });

  test('draws the startup wait tail on the wait badge popup line', () => {
    const view = interactiveView({
      kind: 'inquiry',
      turn_state: 'question',
      startup_wait: LOGIN_WAIT
    });

    render(
      waitStatusBadge({
        wait_reasons: [
          waitReason({
            kind: 'recovery',
            verdict: 'action_required',
            verdict_reason: {
              code: 'decision',
              message: '대화 세션이 답을 기다림'
            }
          })
        ],
        interactive_sessions: [view],
        now: STARTED + 7 * MINUTE
      }),
      mount
    );

    expect(mount.querySelector('.wait-verdict')?.textContent || '').toContain(
      '대화 세션 bdui-inquiry:resolve-UI-x1 · 시작 화면 대기 7분'
    );
  });
});

describe('interactive session badges', () => {
  // 종류 이름은 `대화 세션` 하나이고 무엇에서 열렸는지와 fork·같은 세션·새
  // 세션·복구 구분은 title에만 있다 (UI-18a5 §3.5).
  const LABEL = '▤ 대화 세션 · bdui-inquiry:resolve-UI-x1';
  test.each([
    [{}, LABEL, '실패 · fork · attempt 12345678'],
    [
      { source: 'session_ref', kind: 'inquiry' },
      LABEL,
      '확인 필요 · fork · session_ref'
    ],
    [
      { mode: 'fresh', source: 'fresh', fallback_reason: 'no_session_ref' },
      LABEL,
      '실패 · 새 세션 · no_session_ref'
    ],
    [
      { kind: 'inquiry', mode: 'resume', source: 'attempt' },
      LABEL,
      '확인 필요 · 같은 세션 · attempt 12345678'
    ],
    [
      {
        kind: 'inquiry',
        mode: 'fresh',
        source: 'fresh',
        fallback_reason: 'no_session_id'
      },
      LABEL,
      '확인 필요 · 새 세션 · no_session_id'
    ],
    [{ mode: null, source: 'recovered' }, LABEL, '실패 · 복구'],
    [
      { kind: 'external_resume', mode: 'resume', source: 'session_ref' },
      LABEL,
      '외부 작업 완료 · resume · session_ref'
    ]
  ])('renders the label and provenance for %j', (patch, label, title) => {
    const view = interactiveView(/** @type {any} */ (patch));

    render(
      interactiveSessionBadgesTemplate([view], { bead_id: 'UI-x1' }),
      mount
    );

    const badge = /** @type {HTMLButtonElement} */ (
      mount.querySelector('.interactive-session-badge')
    );
    expect(badge.textContent?.trim()).toBe(label);
    expect(badge.title).toBe(`${title} · bdui-inquiry:resolve-UI-x1`);
    expect(badge.dataset).toMatchObject({
      sessionProvider: 'claude',
      sessionId: 'sid',
      beadId: 'UI-x1'
    });
  });

  test('renders an inert span before the session id arrives', () => {
    const view = interactiveView({ session_id: null });

    render(
      interactiveSessionBadgesTemplate([view], { bead_id: 'UI-x1' }),
      mount
    );

    expect(mount.querySelector('.interactive-session-badge')?.tagName).toBe(
      'SPAN'
    );
  });

  test('leaves the Discord link to the slot-1 operation (UI-vviq)', () => {
    const view = interactiveView({
      discord_url: 'https://discord.com/channels/1/2'
    });

    render(
      interactiveSessionBadgesTemplate([view], { bead_id: 'UI-x1' }),
      mount
    );

    expect(mount.querySelector('a')).toBeNull();
  });

  test.each([null, 'https://discord.com/channels/1/2'])(
    'renders the ↗ Discord link button only with its URL (%s)',
    (discord_url) => {
      const view = interactiveView({ discord_url });

      render(interactiveSessionDiscordTemplate([view]), mount);

      const link = mount.querySelector('a');
      expect(link?.getAttribute('href') || null).toBe(discord_url);
      if (discord_url) {
        expect([
          link?.className,
          link?.getAttribute('target'),
          link?.getAttribute('rel')
        ]).toEqual([
          'op-btn interactive-session-discord',
          '_blank',
          'noopener'
        ]);
      }
    }
  );

  test('draws a disabled connection control for a pending thread', () => {
    const view = interactiveView({ discord_pending: true });

    render(interactiveSessionDiscordTemplate([view]), mount);

    const pending = /** @type {HTMLButtonElement|null} */ (
      mount.querySelector('button.op-btn.interactive-session-discord-pending')
    );
    expect([pending?.disabled, pending?.textContent?.trim()]).toEqual([
      true,
      'Discord 연결 중'
    ]);
  });

  test.each(
    /** @type {Array<[string, Partial<import('./lane-model.js').InteractiveSessionView>]>} */ ([
      ['closing', { closing: true }],
      ['session lane', { kind: 'session_lane' }]
    ])
  )('draws no Discord operation for a %s conversation', (_name, patch) => {
    const view = interactiveView({
      discord_url: 'https://discord.com/channels/1/2',
      ...patch
    });

    render(interactiveSessionDiscordTemplate([view]), mount);

    expect(mount.innerHTML.replace(/<!--.*?-->/g, '').trim()).toBe('');
  });

  test('renders both session kinds', () => {
    const views = [
      interactiveView(),
      interactiveView({ kind: 'inquiry', key: 'UI-x1:inquiry' })
    ];

    render(
      interactiveSessionBadgesTemplate(views, { bead_id: 'UI-x1' }),
      mount
    );

    expect(mount.querySelectorAll('.interactive-session-badge')).toHaveLength(
      2
    );
  });

  test.each([false, true])(
    'renders a single closing label when needed (%s)',
    (closing) => {
      const views = [
        interactiveView({ closing }),
        interactiveView({ closing })
      ];

      render(interactiveSessionClosingTemplate(views), mount);

      expect(mount.textContent).toBe(closing ? '세션 닫는 중' : '');
    }
  );

  test.each(/** @type {const} */ (['queue', 'pr_wait', 'done', 'three_line']))(
    'places sessions in the identity row of %s',
    (lane) => {
      const row = renderRow({
        lane: lane === 'three_line' ? 'done' : lane,
        done_layout: lane === 'three_line' ? 'three_line' : undefined,
        interactive_sessions: [interactiveView({ closing: true })]
      });

      const badge = row.querySelector('.interactive-session-badge');

      expect(
        badge?.closest('.worker-mini__head, .worker-mini__row1')
      ).not.toBeNull();
      expect(
        row.querySelector('.interactive-session-closing')?.textContent
      ).toBe('세션 닫는 중');
    }
  );

  test('keeps candidate sessions in the identity slot when supplied', () => {
    const item = { interactive_sessions: [interactiveView()] };

    const card = renderCandidate(item);

    expect(
      card.querySelector('.worker-card__head .interactive-session-badge')
    ).not.toBeNull();
  });

  test('preserves the resolve action alongside a live session', () => {
    /** @type {Partial<import('./lanes.js').MiniItem>} */
    const item = {
      lane: 'pr_wait',
      resolve_action: true,
      resolve_label: '이어하기',
      done: false,
      interactive_sessions: [interactiveView()]
    };

    const row = renderRow(item);

    expect(
      row.querySelector('.worker-mini__resolve')?.textContent?.trim()
    ).toBe('이어하기');
  });
});

describe('inquiry session live card (UI-ri8n)', () => {
  const NOW = 10 * 60_000;

  test.each([
    ['running', '▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 작업 중 8분'],
    ['question', '▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 확인 필요'],
    ['limit', '▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 한도'],
    ['idle', '▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 턴 종료 8분'],
    [null, '▤ 대화 세션 · bdui-inquiry:resolve-UI-x1']
  ])('renders the %s turn tail on the badge', (turn_state, label) => {
    const view = interactiveView({
      kind: 'inquiry',
      turn_state: /** @type {any} */ (turn_state),
      turn_state_since: 2 * 60_000
    });

    render(
      interactiveSessionBadgesTemplate([view], { bead_id: 'UI-x1', now: NOW }),
      mount
    );

    expect(
      mount.querySelector('.interactive-session-badge')?.textContent?.trim()
    ).toBe(label);
  });

  test.each([
    ['running', null, null, '대화 중 8분'],
    ['idle', 5, null, '확인 필요'],
    ['question', null, null, '확인 필요'],
    ['limit', null, null, '한도'],
    ['limit', 5, 'takeover', '한도'],
    ['idle', 5, 'takeover', '직접 마무리 중'],
    ['running', 5, 'takeover', '직접 마무리 중']
  ])(
    'renders a %s conversation turn with processed %s and result %s as %s',
    (turn_state, processed_message_at, result_kind, tail) => {
      const view = interactiveView({
        kind: 'inquiry',
        turn_state: /** @type {any} */ (turn_state),
        turn_state_since: 2 * 60_000,
        conversation: {
          processed_message_at,
          result: result_kind ? { kind: result_kind } : null
        }
      });

      render(
        interactiveSessionBadgesTemplate([view], {
          bead_id: 'UI-x1',
          now: NOW
        }),
        mount
      );

      expect(
        mount.querySelector('.interactive-session-badge')?.textContent?.trim()
      ).toMatch(new RegExp(` · ${tail}$`));
    }
  );

  test('renders the full badge of a same-session conversation turn', () => {
    const view = interactiveView({
      kind: 'inquiry',
      mode: 'resume',
      source: 'attempt',
      turn_state: 'running',
      turn_state_since: 2 * 60_000,
      conversation: { processed_message_at: null, result: null }
    });

    render(
      interactiveSessionBadgesTemplate([view], { bead_id: 'UI-x1', now: NOW }),
      mount
    );

    expect(
      mount.querySelector('.interactive-session-badge')?.textContent?.trim()
    ).toBe('▤ 대화 세션 · bdui-inquiry:resolve-UI-x1 · 대화 중 8분');
  });

  test.each([
    [{ kind: 'external_resume', mode: 'resume' }, '▤ 대화 세션 · dev:7'],
    [
      {
        kind: 'inquiry',
        mode: 'resume',
        turn_state: 'running',
        turn_state_since: 5 * 60_000,
        conversation: { processed_message_at: null, result: null }
      },
      '▤ 대화 세션 · dev:7 · 대화 중 5분'
    ],
    [{ kind: 'resolve', mode: 'fresh', source: 'fresh' }, '▤ 대화 세션 · dev:7']
  ])('puts the window place on the badge label for %j', (patch, label) => {
    const view = interactiveView({
      tmux_session: 'dev',
      tmux_window: '7',
      .../** @type {any} */ (patch)
    });

    render(
      interactiveSessionBadgesTemplate([view], { bead_id: 'UI-x1', now: NOW }),
      mount
    );

    expect(
      mount.querySelector('.interactive-session-badge')?.textContent?.trim()
    ).toBe(label);
  });

  test('keeps the same-session mode word in the badge title', () => {
    const view = interactiveView({
      kind: 'inquiry',
      mode: 'resume',
      tmux_session: 'dev',
      tmux_window: '7'
    });

    render(
      interactiveSessionBadgesTemplate([view], { bead_id: 'UI-x1', now: NOW }),
      mount
    );

    expect(
      /** @type {HTMLElement} */ (
        mount.querySelector('.interactive-session-badge')
      ).title
    ).toBe('확인 필요 · 같은 세션 · attempt 12345678 · dev:7');
  });

  test('draws the handoff button beside the resolve action', () => {
    const item = {
      lane: 'queue',
      done: false,
      resolve_action: true,
      resolve_label: '이어하기',
      other_actions: [
        {
          button: /** @type {const} */ ('handoff'),
          label: 'Worker에 작업 재개 요청',
          op: 'worker-conversation-handoff',
          title: '작업 재개',
          attempt_id: 'a1',
          enabled: true
        }
      ],
      handoff_attempt_id: 'a1',
      wait_reasons: [waitReason({ kind: 'recovery' })]
    };

    const row = renderRow(/** @type {any} */ (item));

    const button = /** @type {HTMLElement|null} */ (
      row.querySelector(
        '.worker-mini__resolve + .worker-actions .worker-mini__handoff'
      )
    );
    expect(button?.textContent?.trim()).toBe('Worker에 작업 재개 요청');
    expect(button?.dataset.attemptId).toBe('a1');
  });

  test('draws the progress line under the reason of a waiting row', () => {
    const item = {
      lane: 'queue',
      done: false,
      wait_reasons: [waitReason({ kind: 'recovery', headline: '막힘 문장' })],
      interactive_sessions: [
        interactiveView({
          kind: 'inquiry',
          last_message: {
            text: 'make test 재실행 중',
            at: Date.now() - 180_000
          }
        })
      ]
    };

    const row = renderRow(/** @type {any} */ (item));

    const line = row.querySelector('.rtile__activity--session');
    expect(line?.textContent).toContain('▤ make test 재실행 중');
    expect(line?.textContent).toContain('3분 전');
  });

  test('omits the progress line without a last message', () => {
    const item = {
      lane: 'queue',
      done: false,
      wait_reasons: [waitReason({ kind: 'recovery' })],
      interactive_sessions: [interactiveView({ kind: 'inquiry' })]
    };

    const row = renderRow(/** @type {any} */ (item));

    expect(row.querySelector('.rtile__activity--session')).toBeNull();
  });

  test('replaces the times line with the inquiry age', () => {
    const item = {
      lane: 'queue',
      done: false,
      wait_reasons: [waitReason({ kind: 'recovery', since: 1 })],
      interactive_sessions: [
        interactiveView({ kind: 'inquiry', launched_at: Date.now() - 300_000 })
      ]
    };

    const row = renderRow(/** @type {any} */ (item));

    expect(row.querySelector('.wait-reason__times')?.textContent?.trim()).toBe(
      '대화 세션 5분째'
    );
  });

  test('adds the inquiry line to the wait badge popup', () => {
    const view = interactiveView({ kind: 'inquiry', turn_state: 'question' });

    render(
      waitStatusBadge({
        wait_reasons: [
          waitReason({
            kind: 'recovery',
            verdict: 'action_required',
            verdict_reason: {
              code: 'decision',
              message: '대화 세션이 답을 기다림'
            }
          })
        ],
        interactive_sessions: [view]
      }),
      mount
    );

    const text = mount.querySelector('.wait-verdict')?.textContent || '';
    expect(text).toContain('대화 세션이 답을 기다림');
    expect(text).toContain('대화 세션 bdui-inquiry:resolve-UI-x1 · 확인 필요');
  });

  test('draws no resolve button on a recovery row without resolve_action', () => {
    const item = {
      lane: 'queue',
      done: false,
      wait_reasons: [waitReason({ kind: 'recovery' })]
    };

    const row = renderRow(/** @type {any} */ (item));

    expect(row.querySelector('.worker-mini__resolve')).toBeNull();
  });
});

/**
 * @param {Partial<import('./lanes.js').MiniItem>} item
 * @returns {HTMLElement}
 */
function renderRow(item) {
  render(
    miniRow(
      /** @type {any} */ ({
        id: 'UI-x1',
        title: '완료된 아주 긴 제목이 한 줄을 다 써도 잘리지 않아야 한다',
        draggable: false,
        lane: 'done',
        done: true,
        ...item
      })
    ),
    mount
  );
  return /** @type {HTMLElement} */ (mount.querySelector('.worker-mini'));
}

/**
 * @param {Partial<import('./lanes.js').MiniItem>} item
 * @param {import('./lanes.js').PlaceMenu|null} [place_menu]
 * @returns {HTMLElement}
 */
function renderCandidate(item, place_menu = null) {
  render(
    candidateCard(
      /** @type {any} */ ({
        id: 'UI-qf',
        title: 'quick fix',
        draggable: true,
        queue_placeable: true,
        lane: 'candidate',
        reason: '',
        workflow: {
          route: 'quick_fix',
          route_source: 'explicit',
          stages: {
            impl: { fill: 'none', glyph: null, stale: false },
            close: { fill: 'none', glyph: null, stale: false }
          }
        },
        ...item
      }),
      place_menu
    ),
    mount
  );
  return /** @type {HTMLElement} */ (mount.querySelector('.worker-card'));
}

const USAGE = {
  input_tokens: 1000,
  output_tokens: 500,
  total_tokens: 1500,
  cost_usd: 0.42
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date(2026, 8, 17, 12, 0).getTime();

beforeEach(() => {
  document.body.innerHTML = '<div id="lane"></div>';
  mount = /** @type {HTMLElement} */ (document.getElementById('lane'));
});

/**
 * @param {Partial<import('../../../server/worker/wait-judgment.js').WaitReason>} [patch]
 * @returns {import('../../../server/worker/wait-judgment.js').WaitReason}
 */
function waitReason(patch = {}) {
  return {
    kind: 'prerequisite',
    subject: { bead_id: 'A-1', root_dir: '/repo' },
    headline: 'A-2 완료를 기다림',
    release: '선행 해제 후 자동 복귀',
    verdict: 'normal',
    targets: [{ id: 'A-2', kind: 'issue' }],
    actions: [],
    notify_plan: { on_complete: 'none', on_overdue: 'none' },
    ...patch
  };
}

describe('server wait judgment rendering', () => {
  test('counts recovery subjects once and exposes their action-required reasons', () => {
    const reason = waitReason({
      kind: 'recovery',
      verdict: 'action_required',
      targets: []
    });

    const summary = blockedSummary([
      { root_dir: '/repo', wait_reasons: [reason, reason] }
    ]);

    expect(summary.count).toBe(1);
    expect(summary.action_count).toBe(1);
    expect(summary.groups.map((group) => group.label)).toEqual(['확인 필요']);
    expect(summary.groups[0].entries[0].id).toBe('A-1');
  });

  test('keeps one recovery body when server wait reasons are available', () => {
    const reason = waitReason({
      kind: 'recovery',
      headline: '승인 범위를 선택해 주세요',
      targets: []
    });

    render(
      runningTile(
        /** @type {any} */ ({
          bead_id: 'A-1',
          attempt_id: 'a',
          title: '복구 작업',
          waiting: true,
          wait: {
            cause: 'session_ended_unresolved',
            summary: '이전 문장',
            blockers: [],
            recovery: { label: '확인 대기', sentence: '원인과 결과 확인' }
          },
          wait_reasons: [reason]
        }),
        Date.now()
      ),
      mount
    );

    expect(mount.querySelector('.rtile__held-summary')).toBeNull();
    expect(mount.textContent).toContain('승인 범위를 선택해 주세요');
    expect(mount.textContent).not.toContain('이전 문장');
  });

  test('renders one parked session sentence when a server reason is present', () => {
    const reason = waitReason({
      kind: 'awaiting_user',
      verdict: 'action_required',
      headline: '사용자 결정 대기 · 방향 선택'
    });

    render(
      runningTile(
        /** @type {any} */ ({
          bead_id: 'A-1',
          attempt_id: 'parked',
          title: '방향 선택',
          parked: true,
          failure: { summary: '중복된 파킹 문장' },
          wait_reasons: [reason]
        }),
        Date.now()
      ),
      mount
    );

    expect(
      mount.querySelector('.wait-reason__headline')?.textContent?.trim()
    ).toBe(reason.headline);
    expect(mount.querySelector('.rtile__held-summary')).toBeNull();
  });

  test('groups provider and human aliases together without empty groups', () => {
    const kinds = /** @type {const} */ ([
      'provider_hold',
      'awaiting_user',
      'recovery'
    ]);

    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: kinds.map((kind, index) =>
          waitReason({
            kind,
            subject: { root_dir: '/repo', bead_id: `A-${index}` }
          })
        )
      }
    ]);

    expect(
      summary.groups.map((group) => [group.label, group.entries.length])
    ).toEqual([
      ['공급자', 1],
      ['확인 필요', 2]
    ]);
  });

  test('omits external actions without record coordinates', () => {
    const lines = waitReasonLines(
      waitReason({
        kind: 'external_job',
        actions: [
          {
            op: 'external_wait_check',
            label: '[지금 확인]',
            payload: { root_dir: '/repo' }
          }
        ]
      })
    );

    render(html`${lines.actions}`, mount);

    expect(mount.querySelector('button')).toBeNull();
  });

  test('keeps the server verdict after the local reset clock passes', () => {
    const lines = waitReasonLines(
      waitReason({ kind: 'provider_hold', resets_at: 100, verdict: 'normal' }),
      { now: 1_000_000 }
    );

    render(html`${lines.badge}`, mount);

    expect(mount.querySelector('summary')?.textContent).toContain(
      '⏳ 공급자 보류'
    );
    expect(mount.querySelector('summary')?.textContent).not.toContain(
      '리셋까지'
    );
  });
  test.each([
    ['normal', '⛓ 선행 대기'],
    ['overdue', '⚠ 선행 대기 · 지연'],
    ['action_required', '⛔ 선행 대기 · 조치 필요']
  ])('renders the %s verdict and server sentences', (verdict, label) => {
    const lines = waitReasonLines(
      waitReason({
        verdict: /** @type {any} */ (verdict),
        verdict_reason: { code: 'check_overdue', message: '확인 지연' }
      })
    );

    render(
      html`${lines.badge}${lines.body}${lines.actions}${lines.times}`,
      mount
    );

    expect(mount.querySelector('summary')?.textContent?.trim()).toBe(label);
    expect(
      mount.querySelector('.wait-reason__headline')?.textContent?.trim()
    ).toBe('A-2 완료를 기다림');
    expect(mount.querySelector('.wait-reason__release')).toBeNull();
  });

  test('omits unavailable fragments', () => {
    const lines = waitReasonLines(/** @type {any} */ ({ actions: [] }));

    render(
      html`${lines.badge}${lines.body}${lines.actions}${lines.times}`,
      mount
    );

    expect(mount.childElementCount).toBe(0);
    expect(waitReasonLines(null)).toEqual({
      badge: '',
      body: '',
      actions: '',
      times: ''
    });
  });

  test('opens evidence without bubbling a card click', () => {
    const onClick = vi.fn();
    const lines = waitReasonLines(
      waitReason({
        since: 1_700_000_000_000,
        next_check_at: 1_700_000_900_000,
        verdict_reason: {
          code: 'settle_overdue',
          message: '종료 확인 후 두 주기가 지나도 대기가 해제되지 않음'
        }
      })
    );
    render(html`<div @click=${onClick}>${lines.badge}</div>`, mount);

    /** @type {HTMLElement} */ (mount.querySelector('summary')).click();

    expect(mount.querySelector('details')?.open).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
    expect(mount.querySelector('.chip-popover')?.textContent).toContain(
      '대기 시작'
    );
    expect(mount.querySelector('.chip-popover')?.textContent).toContain(
      '다음 확인'
    );
  });

  test('names the wait start in the evidence popup (UI-0bvr §5.4)', () => {
    const since = 1_700_000_000_000;
    const lines = waitReasonLines(
      waitReason({
        since,
        verdict: 'overdue',
        verdict_reason: {
          code: 'settle_overdue',
          message: '종료 확인 후 두 주기가 지나도 대기가 해제되지 않음'
        }
      })
    );

    render(html`${lines.badge}${lines.times}`, mount);
    /** @type {HTMLElement} */ (
      mount.querySelector('.wait-verdict summary')
    ).click();

    expect(mount.querySelector('.chip-popover')?.textContent).toContain(
      `대기 시작 ${formatClockLocal(since)}`
    );
  });

  test('draws no times line for a prerequisite wait (UI-0bvr §5.1)', () => {
    const lines = waitReasonLines(
      waitReason({ since: 1_700_000_000_000, next_check_at: 1_700_000_900_000 })
    );

    render(html`${lines.times}`, mount);

    expect(mount.querySelector('.wait-reason__times')).toBeNull();
  });

  test.each([
    [
      'external_job',
      { since: NOW - 3 * HOUR, next_check_at: NOW + 20 * MINUTE },
      `3시간째 경과 · 다음 ${formatClockLocal(NOW + 20 * MINUTE, NOW)}`
    ],
    [
      'provider_hold',
      { since: NOW - 40 * MINUTE, resets_at: NOW + 2 * HOUR },
      `40분째 보류 · 리셋 ${formatClockLocal(NOW + 2 * HOUR, NOW)}`
    ],
    [
      'retry_wait',
      { since: NOW - 9 * MINUTE, next_check_at: NOW + 6 * MINUTE },
      `9분째 대기 · 다음 재시도 ${formatClockLocal(NOW + 6 * MINUTE, NOW)}`
    ]
  ])(
    'writes the %s times line in the vocabulary words',
    (kind, clocks, text) => {
      const lines = waitReasonLines(
        waitReason({
          kind: /** @type {any} */ (kind),
          headline: '',
          targets: [],
          ...clocks
        }),
        { now: NOW }
      );

      render(html`${lines.times}`, mount);

      expect(
        mount.querySelector('.wait-reason__times')?.textContent?.trim()
      ).toBe(text);
    }
  );

  test('titles the times line with the absolute wait start', () => {
    const since = NOW - 3 * HOUR;
    const lines = waitReasonLines(
      waitReason({
        kind: 'retry_wait',
        headline: '',
        targets: [],
        since,
        next_check_at: NOW + HOUR
      }),
      { now: NOW }
    );

    render(html`${lines.times}`, mount);

    expect(
      mount.querySelector('.wait-reason__times')?.getAttribute('title')
    ).toBe(`대기 시작 ${formatTimestampLocal(since)}`);
  });

  test('reuses offered operations and hides unknown actions', () => {
    const lines = waitReasonLines(
      waitReason({
        kind: 'provider_hold',
        since: 100,
        actions: [
          { op: 'resume', label: '', payload: {} },
          { op: 'probe_now', label: '', payload: { runner: 'codex' } },
          { op: 'unknown', label: 'unknown', payload: {} }
        ]
      })
    );

    render(html`${lines.actions}`, mount);

    expect(mount.querySelectorAll('button')).toHaveLength(1);
    expect(
      mount
        .querySelector('.worker-mini__provider-probe')
        ?.getAttribute('data-since')
    ).toBe('100');
    expect(mount.querySelector('.worker-mini__hold-resume')).toBeNull();
  });

  test.each(['queue', 's1'])(
    'preserves dragging and sequence on prerequisite %s rows',
    (lane) => {
      const row = renderRow({
        id: 'A-1',
        root_dir: '/repo',
        lane: /** @type {import('./lanes.js').MiniItem['lane']} */ (lane),
        draggable: true,
        done: false,
        seq: 2,
        wait_reasons: [waitReason()]
      });

      expect(row.classList.contains('worker-mini--prerequisite')).toBe(true);
      expect(row.getAttribute('draggable')).toBe('true');
      expect(row.getAttribute('data-lane')).toBe(lane);
      expect(row.getAttribute('data-bead-id')).toBe('A-1');
      expect(row.querySelector('.worker-mini__seq')?.textContent?.trim()).toBe(
        '2'
      );
      expect(
        row.querySelector('.wait-reason__headline')?.textContent?.trim()
      ).toBe('A-2 완료를 기다림');
    }
  );

  test.each(['runnable', 'pr_wait', 'done', 'running'])(
    'excludes %s from prerequisite styling',
    (lane) => {
      const row = renderRow({
        lane: /** @type {import('./lanes.js').MiniItem['lane']} */ (lane),
        done: lane === 'done',
        wait_reasons: [waitReason()]
      });

      expect(row.classList.contains('worker-mini--prerequisite')).toBe(false);
      expect(row.querySelector('.wait-verdict')).toBeNull();
    }
  );

  test('counts distinct original issues and omits empty groups', () => {
    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: [
          waitReason(),
          waitReason({
            kind: 'prerequisite_foreign',
            verdict: 'action_required'
          }),
          waitReason({ kind: 'external_job' })
        ]
      }
    ]);

    expect(summary.count).toBe(1);
    expect(summary.action_count).toBe(1);
    expect(summary.queue_line).toEqual([]);
    expect(
      summary.groups.map((group) => [group.label, group.entries.length])
    ).toEqual([
      ['외부 작업', 1],
      ['선행', 1]
    ]);
  });

  test('counts the same ID in different repositories separately', () => {
    const summary = blockedSummary([
      { root_dir: '/repo', wait_reasons: [waitReason()] },
      {
        root_dir: '/other',
        wait_reasons: [
          waitReason({ subject: { root_dir: '/other', bead_id: 'A-1' } })
        ]
      }
    ]);

    expect(summary.count).toBe(2);
  });

  test('omits a zero summary', () => {
    render(html`${blockedSummaryTemplate([{ root_dir: '/repo' }])}`, mount);

    expect(mount.querySelector('.wait-summary')).toBeNull();
  });

  test('scrolls to the matching repository card and highlights it', () => {
    render(
      html`${blockedSummaryTemplate([
          { root_dir: '/repo', wait_reasons: [waitReason()] }
        ])}
        <details>
          <div
            class="worker-mini"
            data-root-dir="/other"
            data-bead-id="A-1"
          ></div>
          <div
            class="worker-mini"
            data-root-dir="/repo"
            data-bead-id="A-1"
          ></div>
        </details>`,
      mount
    );
    const card = /** @type {HTMLElement} */ (
      mount.querySelector('[data-root-dir="/repo"]')
    );
    card.scrollIntoView = vi.fn();

    /** @type {HTMLElement} */ (
      mount.querySelector('.wait-summary__item')
    ).click();

    expect(card.scrollIntoView).toHaveBeenCalled();
    expect(card.classList.contains('wait-reason--highlight')).toBe(true);
    expect(card.closest('details')?.open).toBe(true);
  });

  test('reveals the consumer card for an external wait reason', () => {
    const reason = waitReason({ kind: 'external_job', targets: [] });
    render(
      html`${blockedSummaryTemplate([
          { root_dir: '/repo', wait_reasons: [reason] }
        ])}
        <div
          class="worker-mini"
          data-root-dir="/repo"
          data-bead-id="A-1"
        ></div>`,
      mount
    );
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;

    /** @type {HTMLElement} */ (
      mount.querySelector('.wait-summary__item')
    ).click();

    expect(
      mount
        .querySelector('[data-bead-id="A-1"]')
        ?.classList.contains('wait-reason--highlight')
    ).toBe(true);
  });

  test.each(['usage_limit', 'outage'])(
    'renders server provider judgment for %s without duplicating the probe',
    (kind) => {
      const now = 1_700_000_000_000;
      const reason = waitReason({
        kind: 'provider_hold',
        headline:
          kind === 'usage_limit'
            ? 'codex alias(business) 5h 한도 초과'
            : 'codex 공급자 장애',
        since: now - 1000,
        ...(kind === 'usage_limit' ? { resets_at: now + 600000 } : {}),
        actions: [{ op: 'probe_now', label: '', payload: { runner: 'codex' } }]
      });

      render(
        runningTile(
          /** @type {any} */ ({
            bead_id: 'A-1',
            root_dir: '/repo',
            attempt_id: 'a',
            title: '대기',
            provider_hold: true,
            hold: { kind },
            wait_reasons: [reason]
          }),
          now
        ),
        mount
      );

      expect(
        mount.querySelectorAll('.worker-mini__provider-probe')
      ).toHaveLength(1);
      expect(
        mount.querySelector('.wait-reason__headline')?.textContent?.trim()
      ).toBe(reason.headline);
      expect(
        mount.querySelector('.wait-verdict summary')?.textContent?.trim()
      ).toBe('⏳ 공급자 보류');
    }
  );
});

describe('카드당 대기 상태 배지 하나 (UI-8gem §6)', () => {
  test('draws one badge for a queue row carrying two reasons', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      wait_reasons: [
        waitReason({ kind: 'prerequisite' }),
        waitReason({ kind: 'retry_wait', headline: '곧 재시도' })
      ]
    });

    expect(row.querySelectorAll('.wait-verdict')).toHaveLength(1);
    expect(row.textContent).not.toContain('정상 대기');
    expect(row.querySelector('.wait-reason__release')).toBeNull();
  });

  test('picks the worst verdict as the representative reason', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      wait_reasons: [
        waitReason({ kind: 'prerequisite', verdict: 'normal' }),
        waitReason({
          kind: 'prerequisite_foreign',
          verdict: 'action_required',
          headline: '다른 저장소 선행'
        })
      ]
    });

    expect(
      row.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('⛔ 선행 대기 · 조치 필요');
  });

  test('lists the other reasons and the legend link in the popup', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      wait_reasons: [
        waitReason({ kind: 'prerequisite', verdict: 'action_required' }),
        waitReason({ kind: 'retry_wait', headline: '재시도 예약' })
      ]
    });
    const popover = row.querySelector('.wait-verdict .chip-popover');

    expect(popover?.textContent).toContain('선행 해제 후 자동 복귀');
    expect(popover?.textContent).toContain('다른 사유 1');
    expect(
      popover
        ?.querySelector('.wait-verdict__legend')
        ?.getAttribute('data-help-anchor')
    ).toBe('prerequisite');
  });
});

describe('요약 칩 묶음 (UI-8gem §8)', () => {
  test('leaves the queue line empty without a queue-scope reason (UI-3pu9 §4.2)', () => {
    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: [
          waitReason({
            kind: 'prerequisite',
            subject: { bead_id: 'A-1', root_dir: '/repo' }
          })
        ]
      }
    ]);

    expect(summary.queue_line).toEqual([]);
  });

  test('draws the four shared chips with the short period label', () => {
    render(
      summaryChipsTemplate({
        running: 2,
        pr_wait: 1,
        done: 3,
        range_label: '최근 7일',
        range_short: '7일',
        workspaces: [{ root_dir: '/repo', wait_reasons: [waitReason()] }]
      }),
      mount
    );

    expect(
      Array.from(mount.querySelectorAll('.worker-kpi__chip')).map((chip) =>
        (chip.textContent || '').replace(/\s+/g, ' ').trim()
      )
    ).toEqual(['실행 2', 'PR 1', '7일 완료 3', '막힘 1']);
    expect(
      mount.querySelector('.worker-kpi__chip--done')?.getAttribute('title')
    ).toBe('최근 7일 완료');
  });

  test('reads the chip words from the summary vocabulary table', () => {
    render(
      summaryChipsTemplate({
        running: 0,
        pr_wait: 0,
        done: 0,
        range_label: '오늘',
        range_short: '오늘',
        workspaces: [{ root_dir: '/repo', wait_reasons: [waitReason()] }]
      }),
      mount
    );

    const words = Array.from(mount.querySelectorAll('.worker-kpi__chip')).map(
      (chip) => (chip.textContent || '').replace(/\s+/g, ' ').trim()
    );
    expect(
      SUMMARY_CHIPS.every((row) =>
        words.some((word) => word.includes(row.prefix))
      )
    ).toBe(true);
  });

  test('badges a recovery reason on a plain row with the table fallback label', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      wait_reasons: [
        waitReason({
          kind: 'recovery',
          headline: '수정 작업 대기 · UI-repair · 원인 script_failed'
        })
      ]
    });

    expect(
      row.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('⏸ 확인 필요');
  });

  test('draws both token chip forms from one label', () => {
    render(tokenChipTemplate('Claude τ 2.0k · ≈$1.50'), mount);

    expect(mount.querySelector('.tok__full')?.textContent).toBe(
      'Claude τ 2.0k · ≈$1.50'
    );
    expect(mount.querySelector('.tok__short')?.textContent).toBe(
      'Claude ≈$1.50'
    );
  });
});

/**
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function externalWait(patch = {}) {
  return {
    wait_id: 'w-0123456789ab',
    root_dir: '/repo',
    bead_id: 'A-1',
    owner_kind: 'worker',
    stage: 'detached',
    budget: { turns_total: 3, turns_used: 3 },
    registered_at: '2026-09-21T00:00:00Z',
    next_observation_at: '2026-09-21T03:14:00Z',
    error_count: 0,
    last_error: null,
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '42',
        submitted_at: '2026-09-21T00:00:00Z',
        log_path: '/logs/job.log',
        state: 'RUNNING',
        observed_at: '2026-09-21T03:12:00Z',
        terminal: null
      }
    ],
    completion: null,
    resume: null,
    ...patch
  };
}

describe('consumer external work slots', () => {
  test.each([
    [{}, {}, '⏳ 외부 작업'],
    [
      {
        owner_kind: 'session',
        stage: 'completing',
        completion: { completed_at: '2026-09-21T03:12:00Z' }
      },
      {},
      '✅ 외부 작업 완료'
    ],
    [
      {},
      {
        verdict: 'action_required',
        verdict_reason: {
          code: 'resume_failed',
          message: '재개 실패 · no_session_ref'
        }
      },
      '⛔ 조치 필요 · 재개 실패 · no_session_ref'
    ]
  ])('renders the consumer badge %s', (record, reason, label) => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      external_wait: externalWait(record),
      wait_reasons: [
        waitReason(/** @type {any} */ ({ kind: 'external_job', ...reason }))
      ]
    });

    expect(
      row.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe(label);
    expect(row.textContent).not.toContain('⛓');
    expect(row.querySelector('[data-lane="external_wait"]')).toBeNull();
  });

  test('leaves job coordinates to the detail panel and keeps clocks in slot seven', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      external_wait: externalWait(),
      wait_reasons: [
        waitReason({
          kind: 'external_job',
          headline: 'wallace 작업 42 · RUNNING',
          release: '완료되면 같은 세션을 이어간다'
        })
      ]
    });

    expect(row.textContent).not.toContain('ssh wallace');
    expect(row.textContent).not.toContain('log /logs/job.log');
    expect(row.querySelector('.wait-reason__times')?.textContent).toContain(
      '제출'
    );
    expect(row.querySelector('.wait-reason__times')?.textContent).toContain(
      '마지막 확인'
    );
    expect(row.querySelector('.wait-reason__times')?.textContent).toContain(
      '다음'
    );
    expect(row.querySelector('.wait-reason__release')).toBeNull();
  });

  test('replaces observation clocks with completion time', () => {
    const row = renderRow({
      lane: 'done',
      done: true,
      external_wait: externalWait({
        stage: 'completing',
        completion: { completed_at: '2026-09-21T03:12:00Z' }
      }),
      wait_reasons: [waitReason({ kind: 'external_job' })]
    });

    expect(row.querySelector('.wait-reason__times')?.textContent).toContain(
      '완료'
    );
    expect(row.querySelector('.wait-reason__times')?.textContent).not.toContain(
      '다음'
    );
  });
});

/**
 * One slurm job of the card projection.
 *
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function slurmJob(patch = {}) {
  return {
    adapter: 'slurm',
    ssh_host: 'wallace',
    job_id: '42',
    submitted_at: '2026-09-21T00:00:00Z',
    log_path: '/logs/job.log',
    state: 'RUNNING',
    observed_at: '2026-09-21T03:12:00Z',
    terminal: null,
    ...patch
  };
}

/**
 * A terminal observation of one job.
 *
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function jobEnd(patch = {}) {
  return {
    exit_code: 0,
    evidence: 'sacct COMPLETED',
    recovery_needed: false,
    expected_results: [],
    ...patch
  };
}

describe('external job lines (UI-a119 §3.4)', () => {
  const NOW = Date.parse('2026-09-21T01:29:30Z');

  /**
   * @param {any[]} jobs
   * @param {Record<string, any>} [record]
   * @param {Record<string, any>} [reason]
   */
  function renderJobs(jobs, record = {}, reason = {}) {
    render(
      externalWaitCardParts(
        {
          external_wait: externalWait({ jobs, ...record }),
          wait_reasons: [
            waitReason(
              /** @type {any} */ ({
                kind: 'external_job',
                headline: '잡 2건 · 완료 1 · 실행 1',
                release: '완료되면 같은 세션을 이어간다',
                ...reason
              })
            )
          ]
        },
        NOW
      ).body,
      mount
    );
    return Array.from(mount.querySelectorAll('.external-job')).map((row) =>
      Array.from(row.querySelectorAll('span')).map((cell) =>
        (cell.textContent || '').trim()
      )
    );
  }

  test('draws one line per job in slot three', () => {
    const rows = renderJobs([
      slurmJob(),
      slurmJob({
        job_id: '43',
        state: 'COMPLETED',
        observed_at: '2026-09-21T00:19:00Z',
        terminal: jobEnd()
      })
    ]);

    expect(rows).toEqual([
      ['◐', 'wallace', '42', '실행 중', '1h29m'],
      ['✓', 'wallace', '43', '완료', '19m']
    ]);
  });

  test('keeps the release sentence off the card body', () => {
    renderJobs([slurmJob()]);

    expect(mount.textContent).not.toContain('완료되면 같은 세션');
    expect(mount.querySelector('.wait-reason__headline')).toBeNull();
  });

  test('moves the release sentence into the badge popup', () => {
    const parts = externalWaitCardParts(
      {
        external_wait: externalWait(),
        wait_reasons: [
          waitReason({
            kind: 'external_job',
            release: '완료되면 같은 세션을 이어간다'
          })
        ]
      },
      NOW
    );

    render(parts.badge, mount);

    expect(mount.querySelector('.wait-verdict')?.textContent).toContain(
      '완료되면 같은 세션을 이어간다'
    );
  });

  test('keeps the observation error line after the job lines', () => {
    renderJobs([slurmJob()], {}, { error: '관찰 오류 2회 · ssh timeout' });

    expect(
      mount.querySelector('.external-jobs + .wait-reason__error')?.textContent
    ).toBe('관찰 오류 2회 · ssh timeout');
  });

  test('stops at three lines and an overflow line from five jobs', () => {
    renderJobs(['1', '2', '3', '4', '5'].map((job_id) => slurmJob({ job_id })));

    expect(mount.querySelectorAll('.external-job')).toHaveLength(3);
    expect(mount.querySelector('.external-jobs__more')?.textContent).toBe(
      '외 2건 · 전체는 상세의 잡 표'
    );
  });

  test('falls back to the server headline without a record', () => {
    render(
      externalWaitCardParts(
        {
          wait_reasons: [
            waitReason({
              kind: 'external_job',
              headline: 'wallace 작업 42 · RUNNING · 경과 1h29m',
              release: '관찰 중단으로 대기 키를 해제한다'
            })
          ]
        },
        NOW
      ).body,
      mount
    );

    expect(
      mount.querySelector('.wait-reason__headline')?.textContent?.trim()
    ).toBe('wallace 작업 42 · RUNNING · 경과 1h29m');
    expect(mount.textContent).not.toContain('관찰 중단으로');
  });

  test('draws the job lines on a candidate card', () => {
    const card = renderCandidate({
      external_wait: externalWait(),
      wait_reasons: [waitReason({ kind: 'external_job' })]
    });

    expect(card.querySelectorAll('.external-job')).toHaveLength(1);
  });

  test.each([
    [
      [slurmJob(), slurmJob({ job_id: '43', terminal: jobEnd() })],
      {},
      {},
      '⏳ 외부 작업 · 1/2 완료'
    ],
    [[slurmJob()], {}, {}, '⏳ 외부 작업'],
    [
      [
        slurmJob({ state: 'COMPLETED', terminal: jobEnd() }),
        slurmJob({ job_id: '43', state: 'FAILED', terminal: jobEnd() })
      ],
      { owner_kind: 'session', stage: 'completing' },
      {},
      '✅ 외부 작업 완료 · 2건'
    ],
    [
      [slurmJob(), slurmJob({ job_id: '43', terminal: jobEnd() })],
      {},
      {
        verdict: 'overdue',
        verdict_reason: { code: 'check_overdue', message: '관찰 지연' }
      },
      '⚠ 지연 · 관찰 지연'
    ]
  ])('labels the slot-one badge for case %#', (jobs, record, reason, label) => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      external_wait: externalWait({ jobs, ...record }),
      wait_reasons: [
        waitReason(/** @type {any} */ ({ kind: 'external_job', ...reason }))
      ]
    });

    expect(
      row.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe(label);
  });
});

/**
 * The capacity material of a pending Slurm job (UI-qbgj §3.1).
 *
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function capacity(patch = {}) {
  return {
    reason: 'Resources',
    est_start: '2026-10-08T13:38:00',
    partition: 'debug',
    ahead: { jobs: 39, cpus: 624 },
    slurm: {
      cpu_alloc: 112,
      cpu_total: 112,
      mem_alloc_mb: 900_000,
      mem_total_mb: 1_000_000
    },
    host: {
      name: 'wallace',
      cpus: 112,
      load1: 61.4,
      mem_available_mb: 902 * 1024 + 300
    },
    observed_at: '2026-10-06T05:54:00Z',
    ...patch
  };
}

/**
 * A takeover's local run (UI-qbgj §3.5).
 *
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function localJob(patch = {}) {
  return {
    adapter: 'sjob_local',
    ssh_host: 'wallace',
    local_id: 'L003',
    pid: 4242,
    process_start: 'Tue Oct  6 15:00:00 2026',
    workdir: '/work',
    log_path: '/logs/L003.log',
    exitcode_path: '/home/u/.sjob/local/L003.exitcode',
    submitted_at: '2026-09-21T00:00:00Z',
    expected: [],
    name: 'prostate-run',
    cpus: 16,
    mem_gb: 64,
    takeover_from: {
      job_id: '249043',
      at: '2026-09-21T00:00:00Z',
      cancel_failed: false
    },
    state: 'RUNNING',
    observed_at: '2026-09-21T01:00:00Z',
    terminal: null,
    ...patch
  };
}

describe('external capacity and takeover lines (UI-qbgj §3.6)', () => {
  const NOW = Date.parse('2026-09-21T01:29:30Z');

  /**
   * @param {any[]} jobs
   * @param {number} [now]
   */
  function renderBody(jobs, now = NOW) {
    render(
      externalWaitCardParts(
        {
          external_wait: externalWait({ jobs }),
          wait_reasons: [waitReason({ kind: 'external_job' })]
        },
        now
      ).body,
      mount
    );
    return Array.from(mount.querySelectorAll('.external-job__note')).map(
      (note) => (note.textContent || '').trim()
    );
  }

  test('draws two capacity lines after a lone pending Slurm job', () => {
    const notes = renderBody([
      slurmJob({ state: 'PENDING', capacity: capacity() })
    ]);

    expect(notes).toEqual([
      '대기 사유 자원 부족 · 앞 39건 · Slurm 예상 10/08 13:38',
      'debug CPU 112/112 배정 · 실제 부하 61 · 쓸 수 있는 메모리 902G'
    ]);
    expect(
      mount.querySelector('.external-job__glyph + .external-job__host')
    ).not.toBeNull();
  });

  test('stops the allocation line at the Slurm share without a host', () => {
    const notes = renderBody([
      slurmJob({
        state: 'PENDING',
        capacity: capacity({ host: null, est_start: null, reason: 'Weird' })
      })
    ]);

    expect(notes).toEqual([
      '대기 사유 Weird · 앞 39건',
      'debug CPU 112/112 배정'
    ]);
  });

  test('closes the allocation line with the read time of a stale capacity', () => {
    const local_now = new Date(2026, 8, 21, 10, 30).getTime();

    const notes = renderBody(
      [
        slurmJob({
          state: 'PENDING',
          observed_at: new Date(2026, 8, 21, 10, 15).toISOString(),
          capacity: capacity({
            observed_at: new Date(2026, 8, 21, 10, 0).toISOString()
          })
        })
      ],
      local_now
    );

    expect(notes).toEqual([
      '대기 사유 자원 부족 · 앞 39건 · Slurm 예상 10/08 13:38',
      'debug CPU 112/112 배정 · 실제 부하 61 · 쓸 수 있는 메모리 902G · 10:00 기준'
    ]);
  });

  test('leaves the read time off a capacity read with the job observation', () => {
    const local_now = new Date(2026, 8, 21, 10, 30).getTime();

    const notes = renderBody(
      [
        slurmJob({
          state: 'PENDING',
          observed_at: new Date(2026, 8, 21, 10, 15).toISOString(),
          capacity: capacity({
            observed_at: new Date(2026, 8, 21, 10, 15).toISOString()
          })
        })
      ],
      local_now
    );

    expect(notes[1]).toBe(
      'debug CPU 112/112 배정 · 실제 부하 61 · 쓸 수 있는 메모리 902G'
    );
  });

  test('leaves the capacity lines off the card with two jobs', () => {
    const notes = renderBody([
      slurmJob({ state: 'PENDING', capacity: capacity() }),
      slurmJob({ job_id: '43' })
    ]);

    expect(notes).toEqual([]);
  });

  test('draws a local run line with the host, name and local state', () => {
    renderBody([localJob()]);

    const cells = Array.from(
      mount.querySelectorAll('.external-job > span')
    ).map((cell) => (cell.textContent || '').trim());
    expect(cells).toEqual([
      '◐',
      'wallace',
      'prostate-run',
      '로컬 실행 중',
      '1h29m'
    ]);
  });

  test('draws the cancel-unconfirmed line under a local run', () => {
    const notes = renderBody([
      localJob({
        takeover_from: {
          job_id: '249043',
          at: '2026-09-21T00:00:00Z',
          cancel_failed: true
        }
      })
    ]);

    expect(notes).toEqual(['원 Slurm 249043 취소 미확인 — hold 유지']);
    expect(
      mount.querySelector('.external-job__note')?.getAttribute('data-tone')
    ).toBe('warn');
  });

  test('stands the run-now button right after the check button', () => {
    const payload = { root_dir: '/repo', wait_id: 'w-0123456789ab' };
    const card = renderCandidate({
      external_wait: externalWait({
        jobs: [slurmJob({ state: 'PENDING', capacity: capacity() })]
      }),
      wait_reasons: [
        waitReason({
          kind: 'external_job',
          actions: [
            { op: 'external_wait_check', label: '[지금 확인]', payload },
            {
              op: 'external_wait_takeover',
              label: '▶ 바로 실행',
              placement: 'card',
              payload: {
                ...payload,
                job_id: '42',
                ssh_host: 'wallace',
                capacity: capacity()
              }
            },
            { op: 'external_wait_stop', label: '[관찰 중단]', payload }
          ]
        })
      ]
    });

    const buttons = Array.from(
      card.querySelectorAll('.worker-card__foot [data-external-wait-op]')
    );
    expect(
      buttons.map(
        (button) => /** @type {HTMLElement} */ (button).dataset.externalWaitOp
      )
    ).toEqual([
      'external_wait_check',
      'external_wait_takeover',
      'external_wait_stop'
    ]);
    expect(buttons[1].classList.contains('op-btn')).toBe(true);
    expect(buttons[1].textContent?.trim()).toBe('▶ 바로 실행');
    expect(
      JSON.parse(/** @type {HTMLElement} */ (buttons[1]).dataset.takeover || '')
    ).toMatchObject({ job_id: '42', ssh_host: 'wallace' });
  });
});

/**
 * @returns {any[]}
 */
function externalActions() {
  const payload = { root_dir: '/repo', wait_id: 'w-0123456789ab' };
  return [
    {
      op: 'external_wait_stop',
      label: '[대기 해제]',
      title: '이어가지 않고 대기 키를 지운다',
      payload
    },
    {
      op: 'external_wait_resume',
      label: '[Worker에 작업 재개 요청]',
      title: 'Worker가 보존 세션을 fork해 이어간다',
      payload: { ...payload, mode: 'fork' }
    }
  ];
}

describe('external wait operations sit in slot six (UI-l48z §4.3)', () => {
  test('draws the external operations in the candidate foot', () => {
    const card = renderCandidate({
      external_wait: externalWait({ stage: 'completing' }),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ]
    });

    expect(
      card.querySelectorAll('.worker-card__foot [data-external-wait-op]')
    ).toHaveLength(2);
  });

  test('draws the external operations in the deferred-variant foot', () => {
    render(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-d2',
          title: '보류 외부 대기',
          lane: 'candidate',
          draggable: false,
          queue_placeable: false,
          external_wait: externalWait({ stage: 'completing' }),
          wait_reasons: [
            waitReason({ kind: 'external_job', actions: externalActions() })
          ]
        }),
        null,
        { variant: 'deferred' }
      ),
      mount
    );
    const card = /** @type {HTMLElement} */ (
      mount.querySelector('.worker-card')
    );

    expect(card.classList.contains('worker-card--deferred')).toBe(true);
    expect(
      card.querySelectorAll('.worker-card__foot [data-external-wait-op]')
    ).toHaveLength(2);
    expect(
      card.querySelector('.worker-card__head [data-external-wait-op]')
    ).toBeNull();
  });

  test('drops the queue placement button from an external wait candidate', () => {
    const card = renderCandidate({
      external_wait: externalWait(),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ]
    });

    expect(card.querySelector('.worker-card__place')).toBeNull();
  });

  test('keeps the external operations out of the candidate head', () => {
    const card = renderCandidate({
      external_wait: externalWait(),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ]
    });

    expect(
      card.querySelector('.worker-card__head [data-external-wait-op]')
    ).toBeNull();
  });

  test('carries the server title on each operation button', () => {
    const card = renderCandidate({
      external_wait: externalWait(),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ]
    });

    expect(
      Array.from(card.querySelectorAll('[data-external-wait-op]')).map(
        (button) => button.getAttribute('title')
      )
    ).toEqual([
      '이어가지 않고 대기 키를 지운다',
      'Worker가 보존 세션을 fork해 이어간다'
    ]);
  });

  test('draws the queue row operations in the card foot', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      external_wait: externalWait(),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ]
    });

    expect(
      row.querySelectorAll('.worker-mini__foot [data-external-wait-op]')
    ).toHaveLength(2);
    expect(
      row.querySelector('.worker-mini__head [data-external-wait-op]')
    ).toBeNull();
  });

  test('returns no coordinate chips from the card parts', () => {
    const parts = externalWaitCardParts({
      external_wait: externalWait(),
      wait_reasons: [waitReason({ kind: 'external_job' })]
    });

    expect(Object.keys(parts)).not.toContain('chips');
  });
});

/**
 * @returns {any[]}
 */
function placedExternalActions() {
  const payload = { root_dir: '/repo', wait_id: 'w-0123456789ab' };
  return [
    {
      op: 'external_wait_resume',
      label: '[이어하기]',
      placement: 'card',
      payload: { ...payload, mode: 'session' }
    },
    {
      op: 'external_wait_resume',
      label: '[Worker에 작업 재개 요청]',
      placement: 'card',
      payload: { ...payload, mode: 'fork' }
    },
    {
      op: 'external_wait_stop',
      label: '[대기 해제]',
      placement: 'detail',
      confirm: '이어가지 않고 대기 키를 지웁니다. 계속할까요?',
      payload
    }
  ];
}

describe('세션·워커 이어가기 짝 자리 (UI-18a5 §3.2)', () => {
  /**
   * The foot's button labels in order.
   *
   * @param {Element} root
   * @param {string} selector
   */
  function footLabels(root, selector) {
    return Array.from(root.querySelectorAll(`${selector} button`)).map(
      (button) => button.textContent?.trim()
    );
  }

  test('stands the session button right before the cleanup-retry primary button', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      merge_action: true,
      merge_label: '정리 재시도',
      resolve_action: true,
      resolve_label: '세션에서 해결',
      pair_anchor: 'merge',
      discard_action: true
    });

    const labels = footLabels(row, '.worker-mini__foot');

    expect(labels.slice(0, 2)).toEqual(['세션에서 해결', '정리 재시도']);
  });

  test('stands the session button before the external fork resume on a candidate', () => {
    const card = renderCandidate({
      external_wait: externalWait({ stage: 'completing' }),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ],
      resolve_action: true,
      resolve_label: '이어하기',
      pair_anchor: 'external'
    });

    const labels = footLabels(card, '.worker-card__foot');

    expect(labels).toEqual([
      '이어하기',
      '대기 해제',
      'Worker에 작업 재개 요청'
    ]);
  });

  test('draws no session button on a candidate the decider left without one', () => {
    const card = renderCandidate({
      external_wait: externalWait({ stage: 'completing' }),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ]
    });

    expect(card.querySelector('.worker-mini__resolve')).toBeNull();
  });

  test('labels a failed Bead discard retry as the worker continuation', () => {
    const discard = discardProjection(
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'closing_pr',
          last_error: 'pr_close_failed'
        }
      },
      'UI-x1'
    );

    const row = renderRow({
      lane: 'queue',
      done: false,
      discard,
      resolve_action: true,
      resolve_label: '세션에서 해결',
      pair_anchor: 'discard'
    });

    expect(footLabels(row, '.worker-mini__foot')).toEqual([
      '세션에서 해결',
      '폐기 재시도'
    ]);
  });

  test('keeps the stale-work backup retry words', () => {
    const discard = discardProjection(
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          kind: 'stale_work_backup_fresh',
          phase: 'requested',
          last_error: 'archive_failed'
        }
      },
      'UI-x1'
    );

    expect([discard.label, discard.abandon.label]).toEqual([
      '백업 정리 재시도',
      '백업 포기'
    ]);
  });
});

describe('external wait placement and confirm (UI-r6xq §4.1)', () => {
  test('drops a detail-placed operation from the candidate card', () => {
    const card = renderCandidate({
      external_wait: externalWait({ stage: 'completing' }),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: placedExternalActions() })
      ]
    });

    expect(
      card.querySelector('[data-external-wait-op="external_wait_stop"]')
    ).toBeNull();
  });

  test('drops a detail-placed operation from the deferred-variant card', () => {
    render(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-d2',
          title: '보류 외부 대기',
          lane: 'candidate',
          draggable: false,
          queue_placeable: false,
          external_wait: externalWait({ stage: 'completing' }),
          wait_reasons: [
            waitReason({
              kind: 'external_job',
              actions: placedExternalActions()
            })
          ]
        }),
        null,
        { variant: 'deferred' }
      ),
      mount
    );

    expect(
      mount.querySelectorAll('.worker-card__foot [data-external-wait-op]')
    ).toHaveLength(2);
  });

  test('drops a detail-placed operation from the queue row', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      external_wait: externalWait({ stage: 'completing' }),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: placedExternalActions() })
      ]
    });

    expect(
      row.querySelector('[data-external-wait-op="external_wait_stop"]')
    ).toBeNull();
  });

  test('draws every operation on the detail surface', () => {
    const lines = waitReasonLines(
      waitReason({ kind: 'external_job', actions: placedExternalActions() }),
      { surface: 'detail' }
    );
    render(html`${lines.actions}`, mount);

    expect(mount.querySelectorAll('[data-external-wait-op]')).toHaveLength(3);
  });

  test('carries the confirm sentence on the button', () => {
    const lines = waitReasonLines(
      waitReason({ kind: 'external_job', actions: placedExternalActions() }),
      { surface: 'detail' }
    );
    render(html`${lines.actions}`, mount);

    expect(
      mount
        .querySelector('[data-external-wait-op="external_wait_stop"]')
        ?.getAttribute('data-confirm')
    ).toBe('이어가지 않고 대기 키를 지웁니다. 계속할까요?');
  });

  test('keeps a placement-less operation on the card without confirm', () => {
    const card = renderCandidate({
      external_wait: externalWait(),
      wait_reasons: [
        waitReason({ kind: 'external_job', actions: externalActions() })
      ]
    });

    expect(
      Array.from(card.querySelectorAll('[data-external-wait-op]')).map(
        (button) => button.hasAttribute('data-confirm')
      )
    ).toEqual([false, false]);
  });

  test.each([
    [true, 'session'],
    [false, 'fork']
  ])(
    'makes one resume exit primary when session_preferred=%s',
    (session_preferred, mode) => {
      const lines = waitReasonLines(
        waitReason({ kind: 'external_job', actions: placedExternalActions() }),
        { session_preferred }
      );
      render(html`${lines.actions}`, mount);

      expect(
        Array.from(mount.querySelectorAll('.op-btn--primary')).map((button) =>
          button.getAttribute('data-mode')
        )
      ).toEqual([mode]);
    }
  );
});

describe('merge progress row', () => {
  test('renders the shared fixed position and progress rail', () => {
    const row = renderRow({
      lane: 'pr_wait',
      merge_step: {
        step: 'deploy',
        label: '배포 중',
        index: 4,
        total: 7,
        percent: 57,
        active: true,
        failed: false
      }
    });

    expect(row.classList.contains('worker-mini--merging')).toBe(true);
    expect(row.getAttribute('style')).toContain('--progress: 57%');
    expect(row.textContent?.replace(/\s+/g, '')).toContain('배포중4/7');
  });

  test('marks a failed operation with the existing warning token modifier', () => {
    const row = renderRow({
      lane: 'pr_wait',
      merge_step: {
        step: 'verify',
        label: '검증 실패',
        index: 3,
        total: 7,
        percent: 43,
        active: false,
        failed: true
      }
    });

    expect(row.classList.contains('worker-mini--merge-failed')).toBe(true);
    expect(row.querySelector('.merge-step--failed')).not.toBeNull();
  });
});

describe('done lane row', () => {
  test('renders an agy usage badge on a done row', () => {
    const row = renderRow({
      usage: {
        providers: {
          agy: {
            subtotal: 42,
            breakdown: { output_tokens: 42 },
            unpriced_leg_count: 1
          }
        },
        roles: {}
      }
    });

    expect(row.querySelector('.worker-usage')?.textContent?.trim()).toBe(
      'agy τ 42 · 단가 없음'
    );
  });

  test('renders separate Claude and Codex usage badges without a grand total', () => {
    const row = renderRow({
      usage: {
        providers: {
          claude: {
            subtotal: 15,
            breakdown: { input_tokens: 10, output_tokens: 5 }
          },
          codex: {
            subtotal: 8,
            breakdown: {
              input_tokens: 5,
              output_tokens: 3,
              cache_read_input_tokens: 100,
              reasoning_output_tokens: 2
            }
          }
        },
        roles: {}
      }
    });

    const badges = Array.from(row.querySelectorAll('.worker-usage')).map((el) =>
      el.textContent?.trim()
    );

    expect(badges).toEqual(['Claude τ 15', 'Codex τ 8']);
    expect(row.textContent).not.toContain('τ 23');
    expect(
      Array.from(row.querySelectorAll('.worker-usage'))
        .at(-1)
        ?.getAttribute('title')
    ).toContain('subset');
  });

  test('gives the first line the id with no title or usage badge', () => {
    const row = renderRow({ usage: USAGE });

    const first = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__row1')
    );
    expect(first.querySelector('.worker-mini__id')?.textContent).toContain(
      'UI-x1'
    );
    expect(first.querySelector('.worker-mini__title')).toBeNull();
    expect(first.querySelector('.worker-usage')).toBeNull();
  });

  test('gives the title a line of its own below the id', () => {
    const row = renderRow({ usage: USAGE });

    const second = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__row2')
    );

    expect(second.querySelector('.worker-mini__title')?.textContent).toContain(
      '잘리지 않아야'
    );
  });

  test('puts usage and the completion time on the last line', () => {
    const row = renderRow({ usage: USAGE, done_at: Date.now() - 3_600_000 });

    const last = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__row3')
    );
    expect(last.querySelector('.worker-usage')).not.toBeNull();
    expect(last.querySelector('.worker-mini__done-at')?.textContent).toContain(
      '1시간 전'
    );
  });

  test('omits the completion time when the entry carries none', () => {
    const row = renderRow({ usage: USAGE });

    expect(row.querySelector('.worker-mini__done-at')).toBeNull();
  });

  test('renders the summed attempt work time on the last line', () => {
    const row = renderRow({ work_ms: 754_000 });

    const work_el = row.querySelector('.worker-mini__work');

    expect(work_el?.textContent).toBe('작업 12분 34초');
  });

  test('omits the work time when the entry carries none', () => {
    const row = renderRow({ usage: USAGE });

    expect(row.querySelector('.worker-mini__work')).toBeNull();
  });

  test('keeps the drag contract attributes on the row shell', () => {
    const row = renderRow({});

    expect(row.getAttribute('data-bead-id')).toBe('UI-x1');
    expect(row.getAttribute('data-lane')).toBe('done');
    expect(row.classList.contains('worker-mini--done')).toBe(true);
  });

  test('draws a queue row as the card variant', () => {
    const row = renderRow({ lane: 'queue', done: false, draggable: true });

    expect(row.querySelector('.worker-mini__row1')).toBeNull();
    expect(row.querySelector('.worker-mini__head')).not.toBeNull();
  });
});

describe('waiting row (UI-04vo 직렬 레인)', () => {
  test('renders no bulk checkbox and keeps the decorative grip', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true
    });

    expect(row.querySelector('.worker-mini__select')).toBeNull();
    // 드래그는 행 전체에서 시작하므로 grip은 장식 핸들이다.
    expect(row.getAttribute('draggable')).toBe('true');
    expect(
      row.querySelector('.worker-mini__grip')?.getAttribute('aria-hidden')
    ).toBe('true');
  });

  test('renders a serial-lane row with its sequence number', () => {
    const row = renderRow({
      lane: 's1',
      done: false,
      draggable: true,
      seq: 2
    });

    expect(row.getAttribute('data-lane')).toBe('s1');
    expect(row.querySelector('.worker-mini__seq')?.textContent).toBe('2');
  });

  test('renders a ghost occupancy row dimmed and undraggable', () => {
    const row = renderRow({
      lane: 's1',
      done: false,
      draggable: false,
      ghost: true,
      badges: ['실패 · 점유 유지']
    });

    expect(row.classList.contains('worker-mini--ghost')).toBe(true);
    expect(row.getAttribute('draggable')).toBe('false');
    expect(row.textContent).toContain('실패 · 점유 유지');
  });
});

describe('discovered-from chip', () => {
  test('renders confirmed Worker provenance before a distinct relation', () => {
    const row = renderRow({
      lane: 'queue',
      worker_created_from: 'UI-source',
      worker_created_from_root_dir: '/repo/source',
      from_id: 'UI-related'
    });
    const chips = Array.from(
      /** @type {HTMLElement} */ (row.querySelector('.worker-chips')).children
    );

    expect(chips.map((chip) => chip.textContent?.trim())).toEqual(
      expect.arrayContaining([
        '워커 생성',
        '↩ 생성 원본 UI-source',
        '↩ from UI-related'
      ])
    );
    expect(
      row.querySelector('.worker-created-source')?.getAttribute('data-root-dir')
    ).toBe('/repo/source');
  });

  test('deduplicates the relation and disables an unresolved source', () => {
    const row = renderRow({
      lane: 'done',
      worker_created_from: 'UI-source',
      from_id: 'UI-source'
    });

    expect(row.textContent).toContain('워커 생성');
    expect(row.textContent).toContain('↩ 생성 원본 UI-source');
    expect(row.textContent).not.toContain('↩ from');
    expect(row.querySelector('.worker-created-source')).toBeNull();
    expect(row.querySelector('.ctl-chip--disabled')).not.toBeNull();
  });

  test('draws Worker provenance only on the coordinate line of a worker done row', () => {
    const row = renderRow({
      workflow: /** @type {any} */ ({ route: 'quick_fix' }),
      worker_created_from: 'UI-source',
      worker_created_from_root_dir: '/repo/source'
    });

    expect(
      row.querySelector('.worker-mini__row1 .ctl-chip--worker-created')
    ).toBeNull();
    expect(
      row.querySelector('.worker-mini__row1 .worker-created-source')
    ).toBeNull();
    expect(
      row.querySelector('.worker-mini__row3 .ctl-chip--worker-created')
        ?.textContent
    ).toContain('워커 생성');
    expect(
      row.querySelector('.worker-mini__row3 .worker-created-source')
        ?.textContent
    ).toContain('UI-source');
  });

  test('renders a from chip on a waiting row', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true,
      from_id: 'UI-parent'
    });
    const chip = row.querySelector('.ctl-chip--from');

    expect(chip).not.toBeNull();
    expect(chip?.textContent?.trim()).toContain('↩ from UI-parent');
    expect(chip?.getAttribute('data-from-id')).toBe('UI-parent');
  });

  test('renders the from chip on a done row (UI-refs §3.2)', () => {
    const row = renderRow({
      lane: 'done',
      done: true,
      draggable: false,
      from_id: 'UI-origin'
    });

    const chip = row.querySelector('.worker-mini__row3 .ctl-chip--from');

    expect(chip?.getAttribute('data-from-id')).toBe('UI-origin');
    expect(row.querySelector('.worker-mini__title')).not.toBeNull();
  });

  test('renders the from chip on a three-line done row (UI-refs §3.2)', () => {
    const row = renderRow({
      lane: 'done',
      done: true,
      draggable: false,
      done_layout: 'three_line',
      from_id: 'UI-origin'
    });

    const chip = row.querySelector('.worker-mini__row3 .ctl-chip--from');

    expect(chip?.getAttribute('data-from-id')).toBe('UI-origin');
  });

  test('omits the from chip when from_id is absent', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true
    });

    expect(row.querySelector('.ctl-chip--from')).toBeNull();
  });
});

describe('PR link (UI-kyky §6.1)', () => {
  test('renders an https PR url as the link', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      pr_url: 'https://github.com/o/r/pull/12',
      pr_number: 12
    });

    const link = row.querySelector('a.worker-mini__pr');

    expect(link?.getAttribute('href')).toBe('https://github.com/o/r/pull/12');
    expect(link?.textContent?.trim()).toBe('#12 ↗');
  });

  test('refuses a non-web scheme as a PR link', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      pr_url: 'javascript://host/o/r/pull/12',
      pr_number: 12
    });

    expect(row.querySelector('a.worker-mini__pr')).toBeNull();
  });

  test('refuses a non-integer PR number as a PR link', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      pr_url: 'https://github.com/o/r/pull/12',
      pr_number: 12.5
    });

    expect(row.querySelector('a.worker-mini__pr')).toBeNull();
  });
});

describe('priority badge', () => {
  test('renders the priority badge on a waiting row', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true,
      priority: 1
    });
    const badge = row.querySelector('.worker-pri');

    expect(badge?.textContent?.trim()).toBe('P1');
    expect(badge?.getAttribute('title')).toBe('우선순위 P1');
  });

  test('renders the priority badge on a done row', () => {
    const row = renderRow({ lane: 'done', done: true, priority: 3 });

    expect(row.querySelector('.worker-pri')?.textContent?.trim()).toBe('P3');
  });

  test('renders the priority badge on a candidate card', () => {
    const card = renderCandidate({ priority: 0 });

    expect(card.querySelector('.worker-pri')?.textContent?.trim()).toBe('P0');
  });

  test('clamps an out-of-range priority into P0..P4', () => {
    const row = renderRow({ lane: 'queue', done: false, priority: 9 });

    expect(row.querySelector('.worker-pri')?.textContent?.trim()).toBe('P4');
  });

  test('omits the badge when priority is absent', () => {
    const row = renderRow({ lane: 'queue', done: false });

    expect(row.querySelector('.worker-pri')).toBeNull();
  });

  test('omits the badge when priority is not a number', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      priority: /** @type {any} */ ('2')
    });

    expect(row.querySelector('.worker-pri')).toBeNull();
  });
});

describe('candidate card', () => {
  test('keeps a described quick_fix candidate draggable with an active queue button', () => {
    const card = renderCandidate({});
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(card.getAttribute('draggable')).toBe('true');
    expect(place.disabled).toBe(false);
    expect(place.title).toBe('대기 큐 맨 뒤에 추가');
    expect(card.textContent).not.toContain('워커 비대상');
  });

  test('disables a description-less quick_fix candidate with its honest reason', () => {
    const card = renderCandidate({
      draggable: false,
      queue_placeable: false,
      // 판정은 구조화 필드가 나른다 — `reason`은 표시 문자열일 뿐이다 (§4).
      missing_description: true,
      reason: 'missing_description'
    });
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(card.getAttribute('draggable')).toBe('false');
    expect(card.querySelector('.worker-card__reason')?.textContent).toBe(
      'missing_description'
    );
    expect(place.disabled).toBe(true);
    expect(place.title).toBe('description이 없어 대기 큐에 넣을 수 없습니다');
    expect(card.textContent).not.toContain('워커 비대상');
  });

  test('ignores the display reason string when judging placement', () => {
    const card = renderCandidate({
      draggable: false,
      queue_placeable: false,
      route_ok: true,
      awaiting_user: false,
      missing_description: false,
      placement_spec: 'draft',
      // 어댑터 문구를 그대로 들고 있어도 판정은 구조화 필드만 읽는다 (§4).
      reason: 'missing_description'
    });
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(place.title).toBe('spec이 발행되지 않아 대기 큐에 넣을 수 없습니다');
    expect(
      card.querySelector('.worker-card__readiness')?.textContent?.trim()
    ).toBe('스펙 미발행');
  });

  test('renders lane choices only for the matching candidate menu', () => {
    const card = renderCandidate(
      { reason: '🔒 UI-blocker' },
      {
        bead_id: 'UI-qf',
        lanes: [
          { id: 'parallel', label: '병렬', count: 3 },
          { id: 's1', label: '직렬 1', count: 0 }
        ]
      }
    );

    const choices = Array.from(
      card.querySelectorAll('.worker-card__place-lane')
    );
    expect(
      choices.map((choice) => choice.textContent?.replace(/\s+/g, ' ').trim())
    ).toEqual(['병렬 3', '직렬 1 0']);
    expect(card.querySelector('.worker-card__place')).toBeNull();
    expect(card.querySelector('.worker-card__reason')).toBeNull();
    expect(card.querySelector('.worker-card__place-cancel')).not.toBeNull();
  });

  test('omits the count of an entry that has nothing to count', () => {
    const card = renderCandidate(
      { reason: '🔒 UI-blocker' },
      {
        bead_id: 'UI-qf',
        lanes: [{ id: 'new-lane', label: '+ 새 연결 레인', group: '연결 레인' }]
      }
    );

    expect(card.querySelector('.worker-card__place-count')).toBeNull();
  });

  test('keeps the closed card when the menu belongs to another candidate', () => {
    const card = renderCandidate(
      { reason: '🔒 UI-blocker' },
      {
        bead_id: 'UI-other',
        lanes: [{ id: 'parallel', label: '병렬', count: 3 }]
      }
    );

    expect(card.querySelector('.worker-card__place')).not.toBeNull();
    expect(card.querySelector('.worker-card__reason')?.textContent).toBe(
      '🔒 UI-blocker'
    );
    expect(card.querySelector('.worker-card__place-menu')).toBeNull();
  });

  test('keeps lane choices closed when the candidate loses eligibility', () => {
    const card = renderCandidate(
      { draggable: false, queue_placeable: false, reason: 'spec 없음' },
      {
        bead_id: 'UI-qf',
        lanes: [{ id: 'parallel', label: '병렬', count: 3 }]
      }
    );
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(place.disabled).toBe(true);
    expect(card.querySelector('.worker-card__place-menu')).toBeNull();
  });

  test('renders a discovered-from chip on a candidate card', () => {
    const card = renderCandidate({ from_id: 'UI-0' });
    const chip = card.querySelector('.ctl-chip--from');

    expect(chip).not.toBeNull();
    expect(chip?.textContent?.trim()).toContain('↩ from UI-0');
    expect(chip?.getAttribute('data-from-id')).toBe('UI-0');
  });

  test('omits the from chip when from_id is absent', () => {
    const card = renderCandidate({});

    expect(card.querySelector('.ctl-chip--from')).toBeNull();
  });

  // 출처 칩은 좌표다 (UI-251y §5.1 슬롯 5): 정체성 줄이 아니라 좌표 칩 줄에
  // 서고, 그 줄 안에서는 route 칩 바로 다음이다.
  test('places the from chip after the route chip in the coordinate row', () => {
    const card = renderCandidate({ from_id: 'UI-0' });
    const chips = /** @type {HTMLElement} */ (
      card.querySelector('.worker-chips')
    );

    const kids = Array.from(chips.children).map((el) => el.className);

    expect(card.querySelector('.worker-card__head .ctl-chip--from')).toBeNull();
    expect(kids.findIndex((c) => c.includes('ctl-chip--from'))).toBe(
      kids.findIndex((c) => c.includes('ctl-chip--route')) + 1
    );
  });
});

describe('worker-ineligible candidate card (UI-8881, UI-lbm5)', () => {
  const SESSION_LANE_PLACE_TITLE =
    '대기 큐 맨 뒤에 추가 — 세션 레인으로 실행된다';

  test('marks the card with the ineligible chip only', () => {
    const card = renderCandidate({ draggable: false, worker_ineligible: true });

    expect(card.classList.contains('worker-card--ineligible')).toBe(false);
    expect(
      card.querySelector('.worker-card__ineligible')?.textContent?.trim()
    ).toBe('worker-ineligible');
  });

  test('draws the chip with the Board label chip class', () => {
    const card = renderCandidate({ draggable: false, worker_ineligible: true });

    const chip = card.querySelector('.worker-card__ineligible');

    expect(chip?.classList.contains('ctl-chip--label')).toBe(true);
  });

  test('tells the session lane meaning in the chip tooltip', () => {
    const card = renderCandidate({ draggable: false, worker_ineligible: true });

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__ineligible')
    );

    expect(chip.title).toBe(
      '워커 대신 세션 레인으로 실행된다 — 대기열에 올리면 구현 승인'
    );
  });

  test('places the chip at the end of the left group, after the id', () => {
    const card = renderCandidate({ draggable: false, worker_ineligible: true });
    const head = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__head')
    );

    const kids = Array.from(head.children);
    const id_index = kids.findIndex((el) =>
      el.classList.contains('worker-card__id')
    );
    // 속성 칩은 슬롯 1의 묶음 하나에 선다 (UI-refs §3.2).
    const chip_index = kids.findIndex(
      (el) =>
        el.classList.contains('worker-attrs') &&
        el.querySelector('.worker-card__ineligible') !== null
    );

    expect(id_index).toBeGreaterThanOrEqual(0);
    expect(chip_index).toBeGreaterThan(id_index);
    expect(head.querySelector('.ctl-chip--route')).toBeNull();
  });

  test('keeps the drag affordance of a draggable row', () => {
    const card = renderCandidate({ worker_ineligible: true });

    expect(card.getAttribute('draggable')).toBe('true');
    expect(card.querySelector('.worker-card__grip')).not.toBeNull();
  });

  test('enables the queue button with the session lane sentence', () => {
    const card = renderCandidate({ draggable: false, worker_ineligible: true });
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(place.disabled).toBe(false);
    expect(place.title).toBe(SESSION_LANE_PLACE_TITLE);
  });

  test('keeps the missing_description refusal on an unplaceable row', () => {
    const card = renderCandidate({
      draggable: false,
      queue_placeable: false,
      worker_ineligible: true,
      missing_description: true,
      reason: 'missing_description'
    });
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(place.disabled).toBe(true);
    expect(place.title).toBe('description이 없어 대기 큐에 넣을 수 없습니다');
  });

  test('opens the lane menu for an ineligible candidate', () => {
    const card = renderCandidate(
      { worker_ineligible: true },
      {
        bead_id: 'UI-qf',
        lanes: [{ id: 'parallel', label: '병렬', count: 3 }]
      }
    );

    expect(card.querySelector('.worker-card__place-menu')).not.toBeNull();
  });

  test('keeps the id and title elements a click can still reach', () => {
    const card = renderCandidate({
      worker_ineligible: true,
      title: '관측 전용 후보'
    });

    expect(card.querySelector('.worker-card__id')?.textContent).toBe('UI-qf');
    expect(card.querySelector('.worker-card__title')?.textContent).toBe(
      '관측 전용 후보'
    );
  });

  test('leaves an eligible candidate free of the ineligible markers', () => {
    const card = renderCandidate({});

    expect(card.classList.contains('worker-card--ineligible')).toBe(false);
    expect(card.querySelector('.worker-card__ineligible')).toBeNull();
  });
});

describe('session-preferred candidate card (UI-49mc)', () => {
  const EXTERNAL_ROUNDTRIP_TITLE =
    '하네스 밖 상대와 예측 불가 왕복 반복 — 다른 rig 세션·사람·외부 시스템';

  test('draws the default session-preferred chip as 세션 실행 with the contract tooltip', () => {
    const card = renderCandidate({
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip'
    });

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__session-preferred')
    );

    expect(chip.textContent?.trim()).toBe('세션 실행');
    expect(chip.title).toBe(
      `${EXTERNAL_ROUNDTRIP_TITLE}\n누르면 세션 레인 ↔ Worker 전환`
    );
  });

  test('draws the set state as 세션 실행 with aria-pressed', () => {
    const card = renderCandidate({
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip',
      exec_lane: 'session'
    });

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__session-preferred')
    );

    expect(chip.textContent?.trim()).toBe('세션 실행');
    expect(chip.getAttribute('aria-pressed')).toBe('true');
  });

  test('draws the worker state as Worker 실행 unpressed', () => {
    const card = renderCandidate({
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip',
      exec_lane: 'worker'
    });

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__session-preferred')
    );

    expect(chip.textContent?.trim()).toBe('Worker 실행');
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    expect(chip.classList.contains('session-lane-toggle')).toBe(true);
  });

  test('draws the contract tooltip for each added enum reason', () => {
    const reasons = [
      [
        'user_feedback_loop',
        '진행 중 사용자 피드백 없이는 품질이 낮음 — 문안·설계 세부·방향 선택'
      ]
    ];

    const titles = reasons.map(([reason]) => {
      const card = renderCandidate({
        session_preferred: true,
        session_preferred_reason: reason
      });
      return /** @type {HTMLElement} */ (
        card.querySelector('.worker-card__session-preferred')
      ).title;
    });

    expect(titles).toEqual(
      reasons.map(([, title]) => `${title}\n누르면 세션 레인 ↔ Worker 전환`)
    );
  });

  test('omits the chip for a candidate without a valid attachment', () => {
    const card = renderCandidate({ session_preferred: false });

    expect(card.querySelector('.worker-card__session-preferred')).toBeNull();
  });

  test('yields the head slot to worker-ineligible when both are attached', () => {
    const card = renderCandidate({
      draggable: false,
      worker_ineligible: true,
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip'
    });

    expect(card.querySelector('.worker-card__ineligible')).not.toBeNull();
    expect(card.querySelector('.worker-card__session-preferred')).toBeNull();
  });

  test('keeps the card draggable and unshaded', () => {
    const card = renderCandidate({
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip'
    });

    expect(card.getAttribute('draggable')).toBe('true');
    expect(card.classList.contains('worker-card--ineligible')).toBe(false);
  });

  test('renders the lane menu for its own place_menu', () => {
    const card = renderCandidate(
      {
        session_preferred: true,
        session_preferred_reason: 'external_roundtrip'
      },
      {
        bead_id: 'UI-qf',
        lanes: [{ id: 'parallel', label: '병렬', count: 3 }]
      }
    );

    expect(card.querySelector('.worker-card__place-menu')).not.toBeNull();
    expect(card.querySelector('.worker-card__place-lane')).not.toBeNull();
  });

  test('leaves the queue button enabled with the unchanged tooltip', () => {
    const card = renderCandidate({
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip'
    });
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(place.disabled).toBe(false);
    expect(place.title).toBe('대기 큐 맨 뒤에 추가');
  });
});

describe('discard receipts', () => {
  test.each([
    [
      {},
      'UI-x1: 실패한 폐기 작업을 포기합니다. 백업과 폐기는 수행되지 않았고 bead는 폐기 이전 상태로 돌아갑니다. 계속할까요?'
    ],
    [
      { kind: 'stale_work_backup_fresh' },
      'UI-x1: 실패한 백업 작업을 포기합니다. 백업은 만들어지지 않았고 기존 작업은 그대로 남습니다. 계속할까요?'
    ]
  ])('shares exact abandon confirmation wording', (operation, confirmation) => {
    const message = discardAbandonConfirmationMessage('UI-x1', operation);

    expect(message).toBe(confirmation);
  });

  test('uses the shared state-specific confirmation wording', () => {
    expect(discardConfirmationMessage('UI-x1', 'unmerged')).toContain(
      'runner/PR/branch/worktree를 정리하고 이슈를 후보로 되돌립니다'
    );
    expect(discardConfirmationMessage('UI-x1', 'merged')).toContain(
      '실제 원복은 사람이 그 PR을 merge한 뒤 완료됩니다'
    );
  });

  test('keeps the operation and recovery archive in the terminal message', () => {
    expect(
      discardCompletionMessage({
        operation_id: 'op-1',
        receipt: {
          archive_path: '/state/op-1',
          original_pr: { url: 'https://github.com/o/r/pull/1' }
        }
      })
    ).toContain(
      '폐기 완료 · 작업 op-1 · 백업 /state/op-1 · 원본 PR https://github.com/o/r/pull/1'
    );
  });

  test.each([
    [
      'orphan_gitlink_content:vendor/local',
      '매핑 없는 gitlink 경로 vendor/local에 내용이 있습니다 — 저장소에서 그 경로를 정리한 뒤 재시도하거나 포기하세요'
    ],
    [
      'dirty_submodule',
      '서브모듈에 미커밋 변경이나 미초기화 항목이 있습니다 — 정리 후 재시도하세요'
    ],
    [
      'submodule_observation_failed',
      '서브모듈 상태를 읽지 못했습니다 (git 오류) — 워크트리에서 git 명령을 직접 확인하세요'
    ],
    ['archive_failed', null]
  ])('%s의 닫힌 실패 안내를 반환한다', (error, expected) => {
    const guidance = discardFailureGuidance(error);

    expect(guidance).toBe(expected);
  });

  test('maps durable phases to the five user-facing progress labels', () => {
    expect(discardPhaseLabel('requested')).toBe('백업 중');
    expect(discardPhaseLabel('signaled')).toBe('runner 종료 중');
    expect(discardPhaseLabel('runner_terminated')).toBe('PR 정리 중');
    expect(discardPhaseLabel('revert_local_prepared')).toBe('revert PR 대기');
    expect(discardPhaseLabel('rollback_verified')).toBe('원복 배포 중');
  });

  test.each([
    ['runner_stopping', '폐기 중 · 실행 종료 기다리는 중'],
    ['window_closing', '폐기 중 · 세션 창 닫는 중']
  ])('shows the %s hub close stage', (stage, label) => {
    const operations = {
      op1: {
        operation_id: 'op1',
        bead_id: 'UI-x1',
        phase: 'backup_verified',
        hub_close_wait: { stage }
      }
    };

    const discard = discardProjection(operations, 'UI-x1');

    expect(discard.progress).toBe(label);
  });

  test.each([
    [
      'hub_close_timeout_runner',
      '폐기 실패 · 1분 안에 실행 종료를 확인하지 못했습니다'
    ],
    [
      'hub_close_timeout_window',
      '폐기 실패 · 1분 안에 세션 창 닫힘을 확인하지 못했습니다'
    ]
  ])('shows the %s hub timeout with a manual retry', (last_error, label) => {
    const discard = discardProjection(
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'backup_verified',
          last_error
        }
      },
      'UI-x1'
    );

    render(discardReceiptTemplate({ discard }), mount);

    expect(mount.querySelector('[role="alert"]')?.textContent).toContain(label);
    expect(discard.title).toBe(
      `${label} — 카드에서 같은 폐기를 다시 시도할 수 있습니다`
    );
    expect(discard.enabled).toBe(true);
  });

  test('labels abandon variants and excludes abandoned operations', () => {
    const regular = discardProjection(
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'requested',
          last_error: 'archive_failed'
        }
      },
      'UI-x1'
    );
    const stale = discardProjection(
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          kind: 'stale_work_backup_fresh',
          phase: 'requested',
          last_error: 'archive_failed'
        }
      },
      'UI-x1'
    );
    const abandoned = discardProjection(
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'abandoned',
          last_error: 'archive_failed'
        }
      },
      'UI-x1'
    );

    expect(regular.abandon.label).toBe('폐기 포기');
    expect(regular.abandon.title).toBe(
      '실패한 폐기 작업을 포기합니다 — 백업·폐기는 수행되지 않았고 bead는 폐기 이전 상태로 돌아갑니다'
    );
    expect(stale.abandon.label).toBe('백업 포기');
    expect(stale.abandon.title).toBe(
      '실패한 백업 작업을 포기합니다 — 원본은 그대로 남고 새로 시작하지 않습니다'
    );
    expect(abandoned.operation).toBeNull();
    expect(discardPhaseLabel('abandoned')).toBe('폐기 포기됨');
  });

  test.each([
    ['활성 작업 없음', {}, false],
    [
      '진행 중',
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'requested'
        }
      },
      false
    ],
    [
      'requested 실패',
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'requested',
          last_error: 'archive_failed'
        }
      },
      true
    ],
    [
      'requested 밖 phase 실패',
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'backup_verified',
          last_error: 'worktree_remove_failed'
        }
      },
      false
    ]
  ])('%s에서만 포기 action을 노출한다', (_label, operations, expected) => {
    const discard = discardProjection(operations, 'UI-x1');

    const action = discard.abandon.action;

    expect(action).toBe(expected);
  });

  test('shows no deletion before a failed backup has a receipt', () => {
    const discard = discardProjection(
      {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-x1',
          phase: 'requested',
          last_error: 'archive_failed'
        }
      },
      'UI-x1'
    );

    render(discardReceiptTemplate({ discard }), mount);

    expect(mount.textContent).toContain('아직 아무것도 삭제하지 않음');
    expect(mount.textContent).toContain('작업: discard-1');
    expect(mount.textContent).toContain('백업 중');
    expect(mount.textContent).toContain('폐기 실패: archive_failed');
  });

  test.each([
    [
      'orphan_gitlink_content:vendor/local',
      '매핑 없는 gitlink 경로 vendor/local에 내용이 있습니다 — 저장소에서 그 경로를 정리한 뒤 재시도하거나 포기하세요'
    ],
    [
      'dirty_submodule',
      '서브모듈에 미커밋 변경이나 미초기화 항목이 있습니다 — 정리 후 재시도하세요'
    ],
    [
      'submodule_observation_failed',
      '서브모듈 상태를 읽지 못했습니다 (git 오류) — 워크트리에서 git 명령을 직접 확인하세요'
    ]
  ])('attaches %s guidance to retry title and receipt', (error, guidance) => {
    const discard = discardProjection(
      {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-x1',
          phase: 'requested',
          last_error: error
        }
      },
      'UI-x1'
    );

    render(discardReceiptTemplate({ discard }), mount);

    expect(discard.title).toBe(`폐기 실패: ${error} — ${guidance}`);
    expect(mount.textContent).toContain(`폐기 실패: ${error} — ${guidance}`);
  });

  test('keeps the archive path after a failed later phase', () => {
    const discard = discardProjection(
      {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-x1',
          phase: 'runner_terminated',
          last_error: 'pr_close_failed',
          backup: { path: '/state/discard-1' }
        }
      },
      'UI-x1'
    );

    render(discardReceiptTemplate({ discard }), mount);

    expect(mount.textContent).toContain('/state/discard-1');
  });

  test('hides a stale-work archive path while cleanup is still running', () => {
    const discard = discardProjection(
      {
        'stale-work-1': {
          operation_id: 'stale-work-1',
          kind: 'stale_work_backup_fresh',
          bead_id: 'UI-x1',
          phase: 'backup_verified',
          last_error: null,
          backup: { path: '/state/stale-work-1' }
        }
      },
      'UI-x1'
    );

    render(discardReceiptTemplate({ discard }), mount);

    expect(mount.textContent).not.toContain('/state/stale-work-1');
    expect(discard.enabled).toBe(false);
  });

  test('shows stale-work archive and retry only after cleanup failure', () => {
    const discard = discardProjection(
      {
        'stale-work-1': {
          operation_id: 'stale-work-1',
          kind: 'stale_work_backup_fresh',
          bead_id: 'UI-x1',
          phase: 'backup_verified',
          last_error: 'worktree_remove_failed',
          backup: { path: '/state/stale-work-1' }
        }
      },
      'UI-x1'
    );

    render(discardReceiptTemplate({ discard }), mount);

    expect(mount.textContent).toContain('/state/stale-work-1');
    expect(discard.label).toBe('백업 정리 재시도');
    expect(discard.enabled).toBe(true);
  });

  test('shows the current revert PR state after a later failure', () => {
    const discard = discardProjection(
      {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-x1',
          phase: 'revert_pr_wait',
          last_error: 'revert_observe_failed',
          revert_pr: {
            number: 2,
            url: 'https://github.com/o/r/pull/2',
            state: 'OPEN'
          }
        }
      },
      'UI-x1'
    );

    render(discardReceiptTemplate({ discard }), mount);

    expect(mount.textContent?.replace(/\s+/g, ' ')).toContain(
      'revert PR #2 · OPEN'
    );
  });

  test('selects the newest active operation for the bead', () => {
    const discard = discardProjection(
      {
        newer: {
          operation_id: 'newer',
          bead_id: 'UI-x1',
          requested_at: 20,
          phase: 'pr_closed',
          last_error: 'close_failed'
        },
        older: {
          operation_id: 'older',
          bead_id: 'UI-x1',
          requested_at: 10,
          phase: 'requested',
          last_error: 'archive_failed'
        }
      },
      'UI-x1'
    );

    expect(discard.operation?.operation_id).toBe('newer');
    expect(discard.label).toBe('폐기 재시도');
  });

  test('orders failed abandon exits and preserves the normal action order', () => {
    const failed = discardProjection(
      {
        op1: {
          operation_id: 'op1',
          bead_id: 'UI-x1',
          phase: 'requested',
          last_error: 'archive_failed'
        }
      },
      'UI-x1'
    );
    const failed_row = renderRow({
      lane: 'queue',
      done: false,
      discard: failed,
      resolve_action: true,
      resolve_label: '세션에서 해결',
      pair_anchor: 'discard'
    });
    const failed_labels = Array.from(
      failed_row.querySelectorAll('.worker-mini__foot button')
    ).map((button) => button.textContent?.trim());
    const abandon_button = /** @type {HTMLButtonElement} */ (
      failed_row.querySelector('.worker-mini__discard-abandon')
    );
    const abandon_bead_id = abandon_button.dataset.beadId;
    const abandon_operation_id = abandon_button.dataset.operationId;
    const abandon_title = abandon_button.title;
    const normal = discardProjection({}, 'UI-x1');
    const normal_row = renderRow({
      lane: 'pr_wait',
      done: false,
      discard: normal,
      resolve_action: true,
      resolve_label: '이어하기'
    });
    const normal_labels = Array.from(
      normal_row.querySelectorAll('.worker-mini__foot button')
    ).map((button) => button.textContent?.trim());

    expect(failed_labels).toEqual([
      '세션에서 해결',
      '폐기 재시도',
      '폐기 포기'
    ]);
    expect(abandon_bead_id).toBe('UI-x1');
    expect(abandon_operation_id).toBe('op1');
    expect(abandon_title).toBe(
      '실패한 폐기 작업을 포기합니다 — 백업·폐기는 수행되지 않았고 bead는 폐기 이전 상태로 돌아갑니다'
    );
    expect(normal_labels).toEqual(['이어하기', '폐기', '⋯']);
  });
});

describe('repoOpsStripModel (UI-q0uy §4.1)', () => {
  /**
   * @param {Record<string, any>} [patch]
   */
  function card(patch = {}) {
    return {
      operation_id: 'op-1',
      kind: 'deploy',
      state: 'succeeded',
      target_sha: 'c'.repeat(40),
      finished_at: 1000,
      elapsed_ms: 64_000,
      ...patch
    };
  }

  test('renders nothing for a workspace with no repo work at all', () => {
    expect(repoOpsStripModel([], [])).toBeNull();
  });

  test('renders for a workspace whose only state is a stopped cleanup', () => {
    expect(
      repoOpsStripModel([], [{ bead_id: 'UI-a', step: 'branch_cleanup' }])
    ).not.toBeNull();
  });

  test('takes the newest successful deploy as the current one', () => {
    const model = repoOpsStripModel(
      [
        card({
          operation_id: 'old',
          target_sha: 'a'.repeat(40),
          finished_at: 1
        }),
        card()
      ],
      []
    );

    expect(model?.deploy?.sha).toBe('c'.repeat(7));
  });

  test('ignores a failed deploy when naming the current one', () => {
    const model = repoOpsStripModel(
      [card({ state: 'failed', finished_at: 9999 })],
      []
    );

    expect(model?.deploy).toBeNull();
  });

  test('ignores a verify operation when naming the current deployment', () => {
    const model = repoOpsStripModel([card({ kind: 'verify' })], []);

    expect(model?.deploy).toBeNull();
  });

  test('ignores a post-merge job when naming the current deployment', () => {
    const model = repoOpsStripModel(
      [
        card({
          kind: 'job',
          script_path: 'repo-ops/post-merge.d/010-reindex'
        })
      ],
      []
    );

    expect(model?.deploy).toBeNull();
  });

  test('counts a failed post-merge job into 해결 필요', () => {
    const model = repoOpsStripModel(
      [
        card({
          kind: 'job',
          state: 'failed',
          script_path: 'repo-ops/post-merge.d/010-reindex'
        })
      ],
      []
    );

    expect(model?.badge).toEqual({ tone: 'act', label: '해결 필요 1' });
  });

  test('opens the strip for a cleanup stopped at post_merge_jobs', () => {
    expect(
      repoOpsStripModel([], [{ bead_id: 'UI-a', step: 'post_merge_jobs' }])
    ).not.toBeNull();
  });

  test('counts an unresolved failure and a stopped cleanup together', () => {
    const model = repoOpsStripModel(
      [card({ state: 'failed' })],
      [{ bead_id: 'UI-a', step: 'branch_cleanup' }]
    );

    expect(model?.unresolved).toBe(2);
  });

  test('drops an acknowledged failure from the tally', () => {
    const model = repoOpsStripModel(
      [card({ state: 'failed', dismissed: { at: 1, by: 'user' } })],
      []
    );

    expect(model?.badge).toEqual({ tone: 'quiet', label: '모두 정상' });
  });

  test('drops a superseded failure from the tally', () => {
    const model = repoOpsStripModel(
      [card({ state: 'failed', superseded_by: 'op-2' })],
      []
    );

    expect(model?.badge).toEqual({ tone: 'quiet', label: '모두 정상' });
  });
});

describe('formatClock', () => {
  test('renders a timestamp as local HH:MM', () => {
    const at = new Date(2026, 7, 14, 16, 29).getTime();

    expect(formatClock(at)).toBe('16:29');
  });

  test('renders nothing for an absent timestamp', () => {
    expect(formatClock(null)).toBe('');
  });
});

describe('formatElapsed hour tier', () => {
  test('renders hours and minutes past the 60-minute boundary', () => {
    const elapsed_ms = (2 * 60 + 5) * 60 * 1000;

    expect(formatElapsed(elapsed_ms)).toBe('2시간 5분');
  });
});

describe('sumAttemptWorkMs', () => {
  test('sums finished minus started across multiple attempts of the bead', () => {
    const attempts = {
      a1: { bead_id: 'UI-x1', started_at: 1000, finished_at: 4000 },
      a2: { bead_id: 'UI-x1', started_at: 5000, finished_at: 9000 }
    };

    const total = sumAttemptWorkMs(attempts, 'UI-x1');

    expect(total).toBe(7000);
  });

  test('skips attempts with null or missing timestamps', () => {
    const attempts = {
      a1: { bead_id: 'UI-x1', started_at: 1000, finished_at: 4000 },
      a2: { bead_id: 'UI-x1', started_at: null, finished_at: 9000 },
      a3: { bead_id: 'UI-x1', started_at: 1000 }
    };

    const total = sumAttemptWorkMs(attempts, 'UI-x1');

    expect(total).toBe(3000);
  });

  test("skips other beads' attempts", () => {
    const attempts = {
      a1: { bead_id: 'UI-x1', started_at: 1000, finished_at: 4000 },
      a2: { bead_id: 'UI-other', started_at: 0, finished_at: 100_000 }
    };

    const total = sumAttemptWorkMs(attempts, 'UI-x1');

    expect(total).toBe(3000);
  });

  test('returns null when nothing qualifies', () => {
    const attempts = {
      a1: { bead_id: 'UI-x1', started_at: null, finished_at: null },
      a2: { bead_id: 'UI-other', started_at: 0, finished_at: 100_000 }
    };

    const total = sumAttemptWorkMs(attempts, 'UI-x1');

    expect(total).toBeNull();
  });

  test('returns null for a missing or malformed attempts map', () => {
    expect(sumAttemptWorkMs(null, 'UI-x1')).toBeNull();
    expect(sumAttemptWorkMs(undefined, 'UI-x1')).toBeNull();
  });
});

describe('reviewSessionRowState', () => {
  test('reports the running attempt’s origin (UI-qksl §7)', () => {
    const attempts = {
      r1: {
        bead_id: 'UI-x1',
        kind: 'review_session',
        status: 'running',
        origin: 'auto'
      }
    };

    const state = reviewSessionRowState(attempts, 'UI-x1');

    expect(state).toEqual({ active: true, failure: null, origin: 'auto' });
  });

  test('reports the last failed attempt’s origin when none is running', () => {
    const attempts = {
      r1: {
        bead_id: 'UI-x1',
        kind: 'review_session',
        status: 'failed',
        origin: 'auto',
        cause: 'launch_failed:bead_running',
        finished_at: 5
      },
      r2: {
        bead_id: 'UI-x1',
        kind: 'review_session',
        status: 'failed',
        origin: 'click',
        cause: 'receipt_not_current',
        finished_at: 9
      }
    };

    const state = reviewSessionRowState(attempts, 'UI-x1');

    expect(state).toEqual({
      active: false,
      failure: 'receipt_not_current',
      origin: 'click'
    });
  });

  test('prefers the running attempt over an earlier failure', () => {
    const attempts = {
      r1: {
        bead_id: 'UI-x1',
        kind: 'review_session',
        status: 'failed',
        origin: 'click',
        cause: 'receipt_not_current',
        finished_at: 9
      },
      r2: {
        bead_id: 'UI-x1',
        kind: 'review_session',
        status: 'pending',
        origin: 'auto'
      }
    };

    const state = reviewSessionRowState(attempts, 'UI-x1');

    expect(state).toEqual({ active: true, failure: null, origin: 'auto' });
  });

  test('reads an origin outside the enum as none', () => {
    const attempts = {
      r1: {
        bead_id: 'UI-x1',
        kind: 'review_session',
        status: 'running',
        origin: 'queue'
      }
    };

    const state = reviewSessionRowState(attempts, 'UI-x1');

    expect(state).toEqual({ active: true, failure: null, origin: null });
  });

  test('returns no origin for a missing or malformed attempts map', () => {
    expect(reviewSessionRowState(null, 'UI-x1')).toEqual({
      active: false,
      failure: null,
      origin: null
    });
    expect(reviewSessionRowState({ r1: null }, 'UI-x1')).toEqual({
      active: false,
      failure: null,
      origin: null
    });
  });
});

describe('execChipsTemplate', () => {
  test('renders nothing when there are no chips', () => {
    render(execChipsTemplate(null), mount);

    expect(mount.querySelectorAll('.exec-chip')).toHaveLength(0);
  });

  test('renders nothing when both chips are null', () => {
    render(execChipsTemplate({ orchestration: null, worker: null }), mount);

    expect(mount.querySelectorAll('.exec-chip')).toHaveLength(0);
  });

  test('renders only the orchestration chip when the worker chip is null', () => {
    const chips = {
      orchestration: { text: 'claude · opus', title: '오케 툴팁' },
      worker: null
    };

    render(execChipsTemplate(chips), mount);

    expect(mount.querySelectorAll('.exec-chip')).toHaveLength(1);
    expect(mount.querySelector('.exec-chip--orch')).not.toBeNull();
    expect(mount.querySelector('.exec-chip--worker')).toBeNull();
  });

  test('renders only the worker chip when the orchestration chip is null', () => {
    const chips = {
      orchestration: null,
      worker: { text: 'codex · 5.6-sol', title: '워커 툴팁' }
    };

    render(execChipsTemplate(chips), mount);

    expect(mount.querySelectorAll('.exec-chip')).toHaveLength(1);
    expect(mount.querySelector('.exec-chip--worker')).not.toBeNull();
    expect(mount.querySelector('.exec-chip--orch')).toBeNull();
  });

  test('renders both chips with their prefix label and value spans', () => {
    const chips = {
      orchestration: { text: 'claude · opus', title: '오케 툴팁' },
      worker: { text: 'codex · 5.6-sol', title: '워커 툴팁' }
    };

    render(execChipsTemplate(chips), mount);

    const rendered = Array.from(
      mount.querySelectorAll('.exec-chip'),
      (chip) => [
        chip.querySelector('.exec-chip__k')?.textContent,
        chip.querySelector('.exec-chip__v')?.textContent
      ]
    );
    expect(rendered).toEqual([
      ['오케', 'claude · opus'],
      ['워커', 'codex · 5.6-sol']
    ]);
  });

  test('carries each chip tooltip on the title attribute', () => {
    const chips = {
      orchestration: { text: 'claude · opus', title: '오케 툴팁' },
      worker: { text: 'codex · 5.6-sol', title: '워커 툴팁' }
    };

    render(execChipsTemplate(chips), mount);

    expect(mount.querySelector('.exec-chip--orch')?.getAttribute('title')).toBe(
      '오케 툴팁'
    );
    expect(
      mount.querySelector('.exec-chip--worker')?.getAttribute('title')
    ).toBe('워커 툴팁');
  });
});

describe('exec chip placement', () => {
  const CHIPS = {
    orchestration: { text: 'claude · opus', title: '오케 툴팁' },
    worker: { text: 'codex · 5.6-sol', title: '워커 툴팁' }
  };

  /**
   * @param {Element} el
   * @returns {string[]} Direct-child class markers, in document order.
   */
  function childMarkers(el) {
    return Array.from(el.children, (child) => child.className);
  }

  test('puts the waiting row exec chips after the title line', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      exec_chips: /** @type {any} */ (CHIPS)
    });

    const markers = childMarkers(row);
    expect(markers.indexOf('worker-chips worker-chips--run')).toBe(
      markers.indexOf('worker-mini__body') + 1
    );
    expect(row.querySelectorAll('.worker-chips .exec-chip')).toHaveLength(2);
  });

  test('omits the chip line on a waiting row with no slot 5 material', () => {
    const row = renderRow({ lane: 'queue', done: false });

    expect(row.querySelector('.worker-chips')).toBeNull();
  });

  test('puts the card-variant exec chips between the body and the foot', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      revise_action: true,
      revise_enabled: true,
      exec_chips: /** @type {any} */ (CHIPS)
    });

    const markers = childMarkers(row);
    expect(markers.indexOf('worker-chips worker-chips--run')).toBe(
      markers.indexOf('worker-mini__body') + 1
    );
    expect(markers.indexOf('worker-chips worker-chips--run')).toBeLessThan(
      markers.indexOf('worker-mini__foot')
    );
  });

  test('puts the candidate card exec chips before the foot', () => {
    const card = renderCandidate({ exec_chips: /** @type {any} */ (CHIPS) });

    const markers = childMarkers(card);
    expect(markers.indexOf('worker-chips worker-chips--run')).toBeGreaterThan(
      markers.indexOf('worker-card__title')
    );
    expect(markers.indexOf('worker-chips worker-chips--run')).toBeLessThan(
      markers.findIndex((marker) => marker.startsWith('worker-card__foot'))
    );
  });

  test('renders the exec chips on a worker done row', () => {
    const row = renderRow({ exec_chips: /** @type {any} */ (CHIPS) });

    expect(row.querySelectorAll('.worker-mini__row3 .exec-chip')).toHaveLength(
      2
    );
  });

  test('renders the exec chips on a three-line done row', () => {
    const row = renderRow({
      done_layout: 'three_line',
      exec_chips: /** @type {any} */ (CHIPS)
    });

    expect(row.querySelectorAll('.worker-mini__row3 .exec-chip')).toHaveLength(
      2
    );
  });

  test('renders no exec chips on a done row with no attempt record', () => {
    const row = renderRow({ done_layout: 'three_line' });

    expect(row.querySelector('.exec-chip')).toBeNull();
  });

  test('renders no exec chips on a PR-wait row', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      exec_chips: /** @type {any} */ (CHIPS)
    });

    expect(row.querySelector('.exec-chip')).toBeNull();
  });
});

describe('lane origins and independent slot 5 rows (UI-us7l)', () => {
  test.each(['queue', 'pr_wait', 'candidate', 'running'])(
    'preserves judgment order in slot 1 on %s (UI-refs §3.2)',
    (variant) => {
      const item = {
        id: 'A-1',
        bead_id: 'A-1',
        title: 'slot facts',
        complex_reason: 'hard_diagnosis',
        labels: ['backend', 'frontend'],
        lane: variant,
        done: false
      };
      if (variant === 'running') {
        render(runningTile(/** @type {any} */ (item), 5000), mount);
      } else if (variant === 'candidate') {
        renderCandidate(/** @type {any} */ (item));
      } else {
        renderRow(/** @type {any} */ (item));
      }

      expect(
        Array.from(
          mount.querySelectorAll(
            ':is(.worker-card__head, .worker-mini__head, .rtile__hd-main) > .worker-attrs .judgement-chip'
          ),
          (chip) => chip.getAttribute('data-chip-key')
        )
      ).toEqual(['complex', 'frontend', 'backend']);
      expect(
        mount.querySelector(
          '.worker-chips .judgement-chip:not(.worker-card__receipt)'
        )
      ).toBeNull();
    }
  );

  test.each([
    [
      { kind: 'serial', index: 3 },
      '직렬 3',
      '직렬 레인 3 — 이 레인은 이 일감이 끝날 때까지 다음 항목을 내보내지 않는다'
    ],
    [
      { kind: 'parallel' },
      '병렬',
      '병렬 큐 — 슬롯이 남는 한 다른 항목과 함께 실행된다'
    ]
  ])(
    'renders PR origin %j before the route for both repo surfaces',
    (origin, label, tooltip) => {
      for (const workspace_name of [undefined, 'repo-a']) {
        const row = renderRow({
          lane: 'pr_wait',
          done: false,
          workspace_name,
          lane_origin: /** @type {any} */ (origin),
          workflow: /** @type {any} */ ({
            chips: { route: 'spec_backed', route_source: 'explicit' }
          })
        });

        const chip = row.querySelector('.worker-chips--coords .ctl-chip--lane');
        expect(chip?.textContent).toBe(label);
        expect(chip?.getAttribute('title')).toBe(tooltip);
        expect(
          chip?.nextElementSibling?.classList.contains('ctl-chip--route')
        ).toBe(true);
      }
    }
  );

  test.each(
    /** @type {const} */ (['queue', 's1', 'done', 'candidate', 'external'])
  )('omits origin on %s cards', (lane) => {
    /** @type {Partial<import('./lanes.js').MiniItem>} */
    const item = {
      lane: lane === 'external' ? 'pr_wait' : lane,
      done: lane === 'done',
      external: lane === 'external',
      lane_origin: /** @type {const} */ ({ kind: 'parallel' })
    };

    const card = lane === 'candidate' ? renderCandidate(item) : renderRow(item);

    expect(card.querySelector('.ctl-chip--lane')).toBeNull();
  });

  test.each(
    /** @type {const} */ ([
      'queue',
      'pr_wait',
      'done',
      'three_line',
      'candidate'
    ])
  )('keeps coordinate and run rows independent on %s', (variant) => {
    /** @type {Partial<import('./lanes.js').MiniItem>} */
    const base = {
      lane: variant === 'three_line' ? 'done' : variant,
      done: variant === 'done' || variant === 'three_line',
      ...(variant === 'three_line'
        ? { done_layout: /** @type {const} */ ('three_line') }
        : {})
    };
    const renderItem = variant === 'candidate' ? renderCandidate : renderRow;
    const coordinates = renderItem({
      ...base,
      workflow: /** @type {any} */ ({
        chips: { route: 'quick_fix', route_source: 'explicit' }
      })
    });

    expect(
      coordinates.querySelector('.worker-chips--coords .ctl-chip--route')
    ).not.toBeNull();
    expect(coordinates.querySelector('.worker-chips--run')).toBeNull();

    const execution = renderItem({
      ...base,
      workflow: /** @type {any} */ (null),
      ...(variant === 'pr_wait'
        ? {
            usage: /** @type {any} */ ({
              input_tokens: 8,
              output_tokens: 4,
              total_tokens: 12
            })
          }
        : {
            exec_chips: {
              orchestration: { text: 'o', title: 'ot' },
              worker: { text: 'w', title: 'wt' }
            }
          })
    });

    expect(execution.querySelector('.worker-chips--coords')).toBeNull();
    expect(execution.querySelector('.worker-chips--run')).not.toBeNull();
  });
});

/**
 * 카드 배치 문법 (UI-251y §2): 세 렌더러가 공유하는 줄 순서다. 정체성 줄은
 * 조작 버튼만 상대하고, 좌표·실행 사실 칩과 usage는 `.worker-deps` 다음의
 * 슬롯 5 줄 하나에 모인다.
 */
describe('카드 배치 문법 (UI-251y §2)', () => {
  const COORD = {
    workspace_name: 'repo-a',
    root_dir: '/tmp/repo-a',
    from_id: 'UI-0',
    workflow: /** @type {any} */ ({
      route: 'spec_backed',
      chips: { route: 'spec_backed', route_source: 'explicit' }
    }),
    exec_chips: {
      orchestration: { text: 'o', title: 'ot' },
      worker: { text: 'w', title: 'wt' }
    },
    usage: USAGE
  };

  /**
   * @param {Element} el
   * @returns {string[]} Direct-child class markers, in document order.
   */
  function markersOf(el) {
    return Array.from(el.children, (child) => child.className);
  }

  test('keeps every coordinate chip out of the waiting identity row', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true,
      ...COORD
    });
    const line = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__head')
    );

    expect(
      line.querySelector('.worker-mini__repo')?.nextElementSibling?.className
    ).toBe('worker-mini__id');
    expect(line.querySelector('.ctl-chip--route')).toBeNull();
    expect(line.querySelector('.ctl-chip--from')).toBeNull();
    expect(line.querySelector('.worker-usage')).toBeNull();
  });

  test('keeps every coordinate chip out of the card-variant identity row', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      draggable: false,
      ...COORD
    });
    const head = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__head')
    );

    expect(
      head.querySelector('.worker-mini__repo')?.nextElementSibling?.className
    ).toBe('worker-mini__id');
    expect(head.querySelector('.ctl-chip--route')).toBeNull();
    expect(head.querySelector('.ctl-chip--from')).toBeNull();
    expect(head.querySelector('.worker-usage')).toBeNull();
  });

  test('splits waiting coordinates from execution and usage', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true,
      ...COORD
    });
    const chips = /** @type {HTMLElement} */ (
      row.querySelector('.worker-chips')
    );

    expect(markersOf(chips)).toEqual([
      'ui-chip ctl-chip ctl-chip--route',
      'ui-chip ctl-chip ctl-chip--from'
    ]);
    expect(
      markersOf(
        /** @type {HTMLElement} */ (row.querySelector('.worker-chips--run'))
      )
    ).toEqual([
      'exec-chip exec-chip--orch',
      'exec-chip exec-chip--worker',
      'worker-usage'
    ]);
  });

  test('moves the card-variant usage out of the foot into the coordinate row', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      draggable: false,
      merge_action: true,
      ...COORD
    });

    expect(row.querySelector('.worker-chips .worker-usage')).not.toBeNull();
    expect(row.querySelector('.worker-mini__foot .worker-usage')).toBeNull();
    expect(
      row.querySelector('.worker-mini__foot .worker-mini__merge')
    ).not.toBeNull();
  });

  test('draws no foot on a card row whose only foot material was usage', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: false,
      usage: USAGE
    });

    expect(row.querySelector('.worker-mini__foot')).toBeNull();
    expect(row.querySelector('.worker-chips .worker-usage')).not.toBeNull();
  });

  test('ends the foot of every PR 대기 row with ⋯, with no other action too', () => {
    const row = renderRow({
      id: 'UI-p1',
      lane: 'pr_wait',
      done: false,
      draggable: false
    });

    const button = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__actions')?.lastElementChild
    );

    expect([
      button.className,
      button.getAttribute('title'),
      button.getAttribute('aria-label'),
      button.dataset.forceKind,
      button.dataset.forceId
    ]).toEqual([
      'op-btn op-btn--icon worker-force__open',
      '강제 조작',
      '강제 조작',
      'bead',
      'UI-p1'
    ]);
  });

  test('names the 다른 작업 menu that stands before the 강제 조작 ⋯', () => {
    const row = renderRow({
      id: 'UI-p1',
      lane: 'pr_wait',
      done: false,
      draggable: false,
      other_actions: [
        {
          button: /** @type {const} */ ('handoff'),
          label: 'Worker에 작업 재개 요청',
          op: 'worker-conversation-handoff',
          title: '작업 재개',
          enabled: true
        }
      ]
    });

    const buttons = Array.from(
      row.querySelectorAll('.worker-actions__open, .worker-force__open')
    ).map((button) => button.textContent?.trim());

    expect(buttons).toEqual(['⋯ 다른 작업', '⋯']);
  });

  test('draws the dependency chips before the coordinate row', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true,
      dependency_chips: {
        predecessors: [{ id: 'UI-b', label: '⛓ UI-b' }]
      },
      ...COORD
    });

    const markers = markersOf(row);

    expect(
      markers.indexOf('worker-deps worker-deps--primary')
    ).toBeGreaterThanOrEqual(0);
    expect(markers.indexOf('worker-deps worker-deps--primary')).toBeLessThan(
      markers.indexOf('worker-chips worker-chips--coords')
    );
  });

  test('keeps every coordinate chip out of the candidate card head', () => {
    const card = renderCandidate({
      workspace_name: 'repo-a',
      root_dir: '/tmp/repo-a',
      from_id: 'UI-0'
    });
    const head = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__head')
    );

    expect(
      head.querySelector('.worker-card__repo')?.nextElementSibling?.className
    ).toBe('worker-card__id');
    expect(head.querySelector('.ctl-chip--route')).toBeNull();
    expect(head.querySelector('.ctl-chip--from')).toBeNull();
  });

  test('splits candidate coordinates from execution', () => {
    const card = renderCandidate({
      workspace_name: 'repo-a',
      root_dir: '/tmp/repo-a',
      from_id: 'UI-0',
      exec_chips: /** @type {any} */ ({
        orchestration: { text: 'o', title: 'ot' },
        worker: { text: 'w', title: 'wt' }
      })
    });
    const chips = /** @type {HTMLElement} */ (
      card.querySelector('.worker-chips')
    );

    expect(markersOf(chips)).toEqual([
      'ui-chip ctl-chip ctl-chip--route',
      'ui-chip ctl-chip ctl-chip--from'
    ]);
    expect(
      markersOf(
        /** @type {HTMLElement} */ (card.querySelector('.worker-chips--run'))
      )
    ).toEqual(['exec-chip exec-chip--orch', 'exec-chip exec-chip--worker']);
  });

  test('draws no coordinate row on a candidate card without slot 5 material', () => {
    const card = renderCandidate({ workflow: /** @type {any} */ (null) });

    expect(card.querySelector('.worker-chips')).toBeNull();
  });

  test('draws the dependency chips before the candidate coordinate row', () => {
    const card = renderCandidate({
      dependency_chips: /** @type {any} */ ({
        predecessors: [{ id: 'UI-b', label: '⛓ UI-b' }]
      })
    });

    const markers = markersOf(card);

    expect(markers.indexOf('worker-deps worker-deps--primary')).toBeLessThan(
      markers.indexOf('worker-chips worker-chips--coords')
    );
  });

  test('leaves the worker done row carrying its repo and usage as before', () => {
    const row = renderRow({ ...COORD, lane: 'done', done: true });

    expect(
      row.querySelector('.worker-mini__row1 .worker-mini__repo')
    ).not.toBeNull();
    expect(
      row.querySelector('.worker-mini__row3 .worker-usage')
    ).not.toBeNull();
    expect(
      row.querySelector('.worker-chips--run .worker-usage')
    ).not.toBeNull();
  });

  test('draws the PR link on the worker done row', () => {
    const row = renderRow({
      lane: 'done',
      done: true,
      pr_number: 213,
      pr_url: 'https://github.com/o/r/pull/213'
    });

    const link = /** @type {HTMLAnchorElement} */ (
      row.querySelector('.worker-mini__row1 .worker-mini__pr')
    );
    expect(link.getAttribute('href')).toBe('https://github.com/o/r/pull/213');
    expect(link.textContent).toContain('#213');
  });

  test('draws the PR link on the three-line done row', () => {
    const row = renderRow({
      lane: 'done',
      done: true,
      done_layout: 'three_line',
      pr_number: 213,
      pr_url: 'https://github.com/o/r/pull/213'
    });

    const link = /** @type {HTMLAnchorElement} */ (
      row.querySelector('.worker-mini__row1 .worker-mini__pr')
    );
    expect(link.getAttribute('href')).toBe('https://github.com/o/r/pull/213');
    expect(link.textContent).toContain('#213');
  });

  test('omits the done row PR link when only the number is known', () => {
    const row = renderRow({ lane: 'done', done: true, pr_number: 213 });

    expect(row.querySelector('.worker-mini__pr')).toBeNull();
  });

  test('leaves the three-line done row carrying its repo and usage as before', () => {
    const row = renderRow({
      ...COORD,
      lane: 'done',
      done: true,
      done_layout: 'three_line'
    });

    expect(
      row.querySelector('.worker-mini__row1 .worker-mini__repo')
    ).not.toBeNull();
    expect(
      row.querySelector('.worker-mini__row3 .worker-usage')
    ).not.toBeNull();
    expect(
      row.querySelector('.worker-chips--run .worker-usage')
    ).not.toBeNull();
  });
});

describe('worker lanes done row without the 이월 chip (UI-ruwu §6)', () => {
  test('draws no 이월 chip on the worker done row', () => {
    const row = renderRow(
      /** @type {any} */ ({
        lane: 'done',
        done: true,
        carried_to: ['UI-s1']
      })
    );

    expect(row.textContent).not.toContain('이월');
  });

  test('draws no 이월 chip on the three-line done row', () => {
    const row = renderRow(
      /** @type {any} */ ({
        lane: 'done',
        done: true,
        done_layout: 'three_line',
        carried_to: ['UI-s1']
      })
    );

    expect(row.textContent).not.toContain('이월');
  });

  test('keeps the done row to its coordinate lines', () => {
    const row = renderRow(
      /** @type {any} */ ({
        lane: 'done',
        done: true,
        carried_to: ['UI-s1']
      })
    );

    const classes = Array.from(row.children, (el) => el.className);

    expect(classes).toEqual([
      'worker-mini__row1',
      'worker-mini__row2',
      'worker-mini__row3'
    ]);
  });

  test('shows the same exec chips on both done layouts', () => {
    /** @type {Partial<import('./lanes.js').MiniItem>} */
    const item = {
      lane: 'done',
      done: true,
      exec_chips: {
        orchestration: { text: 'codex · sonnet', title: '오케' },
        worker: { text: 'gpt-5-codex · high', title: '워커' }
      }
    };

    const two_line = renderRow(item);
    const three_line = renderRow({ ...item, done_layout: 'three_line' });

    /**
     * @param {HTMLElement} row
     * @returns {string[]}
     */
    const texts = (row) =>
      Array.from(
        row.querySelectorAll('.exec-chip__v'),
        (chip) => chip.textContent?.trim() || ''
      );
    expect(texts(two_line)).toEqual(['codex · sonnet', 'gpt-5-codex · high']);
    expect(texts(three_line)).toEqual(texts(two_line));
  });
});

/**
 * Serialize a rendered template as tag + sorted attributes + text, dropping
 * lit-html's marker comments (engine bookkeeping, not rendered content).
 *
 * @param {any} tpl
 * @returns {string}
 */
function shape(tpl) {
  const host = document.createElement('div');
  render(tpl, host);
  /**
   * @param {Node} node
   * @returns {string}
   */
  const walk = (node) => {
    if (node.nodeType === 8) {
      return '';
    }
    if (node.nodeType === 3) {
      return (node.textContent || '').replace(/\s+/g, ' ');
    }
    const element = /** @type {Element} */ (node);
    const tag = element.tagName.toLowerCase();
    const attrs = Array.from(element.attributes)
      .map((a) => `${a.name}="${a.value}"`)
      .sort()
      .join(' ');
    const kids = Array.from(element.childNodes).map(walk).join('');
    return `<${tag}${attrs ? ` ${attrs}` : ''}>${kids}</${tag}>`;
  };
  return Array.from(host.childNodes).map(walk).join('');
}

/**
 * UI-eey2 §5·§8: the monitor added three OPTIONAL knobs to these templates.
 * The Worker console passes none of them, so its rows must render exactly what
 * they rendered before — these snapshots are what makes "옵션 없으면 불변"
 * checkable rather than merely asserted.
 */
describe('worker templates are unchanged without the monitor options', () => {
  test('renders a waiting row with no dependency or pin markup', () => {
    const row = shape(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-a1',
          title: '대기 행',
          lane: 'queue',
          draggable: true,
          seq: 2,
          badges: ['b'],
          exec_chips: {
            orchestration: { text: 'o', title: 'ot' },
            worker: { text: 'w', title: 'wt' }
          }
        })
      )
    );

    expect(row).toContain('<div class="worker-mini__head">');
    expect(row).not.toContain('worker-deps');
    expect(row).not.toContain('exec-chip--pin');
    expect(row).toMatchInlineSnapshot(
      `"<div class="worker-mini worker-mini--card" data-bead-id="UI-a1" data-lane="queue" draggable="true" style=""> <div class="worker-mini__head"> <span aria-hidden="true" class="worker-mini__grip">⠿</span><span aria-hidden="true" class="worker-mini__seq">2</span><span class="worker-mini__id" title="클릭하면 ID 복사">UI-a1</span><span class="worker-mini__badge" title="">b</span> </div>  <div class="worker-mini__body"><span class="worker-mini__title">대기 행</span></div> <div class="worker-chips worker-chips--run"> <span class="exec-chip exec-chip--orch" title="ot"><span class="exec-chip__k">오케</span><span class="exec-chip__v">o</span></span><span class="exec-chip exec-chip--worker" title="wt"><span class="exec-chip__k">워커</span><span class="exec-chip__v">w</span></span> </div>  </div>"`
    );
  });

  test('renders the worker done row when no layout is asked for', () => {
    const row = shape(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-a2',
          title: '완료 행',
          lane: 'done',
          done: true,
          draggable: false,
          done_at: 1_700_000_000_000,
          work_ms: 65_000
        })
      )
    );

    expect(row).toContain('worker-mini__row1');
    expect(row).not.toContain('worker-mini--three-line');
  });

  test('renders a candidate card with resolved (not pinned) exec chips', () => {
    const card = shape(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-a3',
          title: '후보 카드',
          lane: 'candidate',
          draggable: true,
          queue_placeable: true,
          exec_chips: {
            orchestration: { text: 'o', title: 'ot' },
            worker: { text: 'w', title: 'wt' }
          }
        })
      )
    );

    expect(card).toContain('exec-chip--orch');
    expect(card).not.toContain('exec-chip--pin');
    expect(card).not.toContain('worker-deps');
    expect(card).toMatchInlineSnapshot(
      `"<div class="worker-card" data-bead-id="UI-a3" data-lane="candidate" draggable="true"> <div class="worker-card__head"> <span aria-hidden="true" class="worker-card__grip">⠿</span>  <span class="worker-card__id" title="클릭하면 ID 복사">UI-a3</span>   </div> <div class="worker-card__title">후보 카드</div>   <div class="worker-chips worker-chips--run"> <span class="exec-chip exec-chip--orch" title="ot"><span class="exec-chip__k">오케</span><span class="exec-chip__v">o</span></span><span class="exec-chip exec-chip--worker" title="wt"><span class="exec-chip__k">워커</span><span class="exec-chip__v">w</span></span> </div> <div class="worker-card__foot worker-card__foot--actions-only">   <button class="op-btn op-btn--primary worker-card__place" data-bead-id="UI-a3" title="대기 큐 맨 뒤에 추가" type="button"> ↴ 대기로 </button> </div>  </div>"`
    );
  });

  test('omits the place button from a deferred-variant card', () => {
    const card = shape(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-d1',
          title: '보류 카드',
          lane: 'candidate',
          draggable: false,
          queue_placeable: false
        }),
        null,
        { variant: 'deferred' }
      )
    );

    expect(card).toContain('worker-card--deferred');
    expect(card).not.toContain('↴ 대기로');
  });

  test('draws ↺ 되살리기 on the op-btn part when the shelf asks for it (UI-0d9i §3.5)', () => {
    const host = document.createElement('div');

    render(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-d3',
          title: '보류 카드',
          lane: 'candidate',
          draggable: false,
          queue_placeable: false,
          reason: ''
        }),
        null,
        { variant: 'deferred', revive: true }
      ),
      host
    );

    const button = host.querySelector(
      '.worker-card__foot .worker-card__revive'
    );
    expect(button?.className).toBe('op-btn worker-card__revive');
    expect(button?.textContent?.trim()).toBe('↺ 되살리기');
  });

  test('draws no ↺ 되살리기 on a deferred-variant card without the option', () => {
    const card = shape(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-d4',
          title: '점검 카드',
          lane: 'candidate',
          draggable: false,
          queue_placeable: false
        }),
        null,
        { variant: 'deferred' }
      )
    );

    expect(card).not.toContain('worker-card__revive');
  });

  test('omits the readiness chip from a deferred-variant card', () => {
    const card = shape(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-d2',
          title: '보류 카드',
          lane: 'candidate',
          draggable: false,
          queue_placeable: false,
          blocked: true
        }),
        null,
        { variant: 'deferred' }
      )
    );

    expect(card).not.toContain('data-chip-key="readiness"');
  });

  test('renders the same DOM whether the options object is omitted or empty', () => {
    const item = /** @type {any} */ ({
      id: 'UI-a4',
      title: '동일',
      lane: 'candidate',
      draggable: true,
      exec_chips: { orchestration: { text: 'o', title: 'ot' }, worker: null }
    });

    expect(shape(candidateCard(item, null, {}))).toBe(
      shape(candidateCard(item))
    );
  });
});

describe('worker templates with the monitor options (UI-eey2)', () => {
  /**
   * @param {Record<string, any>} [options]
   */
  function depCard(options = {}) {
    return shape(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-b0',
          title: '의존',
          lane: 'candidate',
          draggable: true
        }),
        null,
        options
      )
    );
  }

  test('draws no dependency button and no head action slot (UI-lx45 §5)', () => {
    const card = depCard();

    expect(card).not.toContain('worker-card__dep');
    expect(card).not.toContain('worker-card__head-actions');
  });

  test('folds the foot of a card that carries no reason', () => {
    const card = depCard();

    expect(card).toContain('worker-card__foot--actions-only');
  });

  test('unfolds the foot of a card that carries a reason', () => {
    const card = shape(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-b0r',
          title: '사유',
          lane: 'candidate',
          draggable: true,
          reason: 'spec 없음'
        }),
        null,
        {}
      )
    );

    expect(card).not.toContain('worker-card__foot--actions-only');
  });

  test('marks only the pinned execution axis', () => {
    const card = shape(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-b1',
          title: '핀',
          lane: 'candidate',
          draggable: true,
          exec_chips: {
            orchestration: {
              text: 'codex',
              title: 'orch\n이슈 핀 — 레포 기본값과 다름',
              pinned: true
            },
            worker: { text: '메인', title: 'worker', pinned: false }
          }
        })
      )
    );

    expect(card).toContain('exec-chip--pin');
    expect(card).toContain('이슈 핀 — 레포 기본값과 다름');
    expect(card).not.toContain('exec-chip--worker exec-chip--pin');
  });

  test('draws the blocked chip', () => {
    const row = shape(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-b2',
          title: '의존',
          lane: 'queue',
          draggable: true,
          dependency_chips: {
            predecessors: [
              { id: 'UI-p', label: '⛓ blocked: UI-p', title: 'pred' }
            ]
          }
        })
      )
    );

    expect(row).toContain('⛓ blocked: UI-p');
    // 칩에는 해제 ✕가 없다 — 끊는 일은 의존성 패널이 확인을 받고 처리한다.
    expect(row).not.toContain('worker-dep__remove');
  });

  test('gives the done row its own title line in three_line layout', () => {
    const row = shape(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-b3',
          title: '완료',
          lane: 'done',
          done: true,
          done_layout: 'three_line',
          workspace_name: 'repo-a',
          root_dir: '/tmp/repo-a',
          done_at: 1_700_000_000_000,
          work_ms: 65_000,
          usage: { input_tokens: 5 }
        })
      )
    );

    expect(row).toContain('worker-mini--three-line');
    expect(row).toContain('worker-mini__row3');
    expect(row).toContain('repo-a');
    expect(row).toMatch(/worker-mini__row2[^]*worker-mini__title/);
  });

  test('draws no dependency block when the chips are all empty', () => {
    const row = shape(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-b4',
          title: '없음',
          lane: 'queue',
          draggable: true,
          dependency_chips: {
            predecessors: []
          }
        })
      )
    );

    expect(row).not.toContain('worker-deps');
  });
});

describe('routeChipTemplate (UI-yrzu §7.1)', () => {
  /**
   * @param {any} workflow
   * @returns {HTMLElement|null}
   */
  function renderChip(workflow) {
    render(routeChipTemplate(workflow), mount);
    return /** @type {HTMLElement|null} */ (
      mount.querySelector('.ctl-chip--route')
    );
  }

  test('draws nothing without a workflow', () => {
    expect(renderChip(null)).toBeNull();
  });

  test('names an unset route when the workflow carries none', () => {
    const chip = renderChip({ chips: {} });

    expect(chip?.textContent).toBe('unset');
    expect(chip?.getAttribute('title')).toBe('route 미핀 (metadata unset)');
  });

  test('names a pinned route with the plain route tooltip', () => {
    const chip = renderChip({
      chips: { route: 'spec_backed', route_source: 'explicit' }
    });

    expect(chip?.textContent).toBe('spec_backed');
    expect(chip?.getAttribute('title')).toBe('route');
    expect(chip?.classList.contains('is-derived')).toBe(false);
  });

  test('says unset on a derived route', () => {
    const chip = renderChip({
      chips: { route: 'quick_fix', route_source: 'derived' }
    });

    expect(chip?.textContent).toBe('unset');
    expect(chip?.getAttribute('title')).toBe('route 미핀 (metadata unset)');
    expect(chip?.classList.contains('is-derived')).toBe(true);
  });

  test('reads the route off the workflow when no chips are projected', () => {
    const chip = renderChip({ route: 'full_plan', route_source: 'derived' });

    expect(chip?.textContent).toBe('unset');
    expect(chip?.classList.contains('is-derived')).toBe(true);
  });

  test('carries the classification as the color attribute', () => {
    const chip = renderChip({
      chips: { route: 'full_plan', route_source: 'explicit' }
    });

    expect(chip?.getAttribute('data-route')).toBe('full_plan');
  });
});

describe('작업 종류 카드 색 (UI-kyky §3.1)', () => {
  /**
   * @param {string} route
   * @returns {any}
   */
  function workflowOf(route) {
    return { chips: { route, route_source: 'explicit' } };
  }

  test('tints a neutral queue row with its own classification', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      workflow: workflowOf('spec_backed')
    });

    expect(row.getAttribute('data-route')).toBe('spec_backed');
    expect(row.classList.contains('worker-mini--route-bg')).toBe(true);
  });

  test('names a derived route as unset on the card too', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      workflow: /** @type {any} */ ({
        chips: { route: 'quick_fix', route_source: 'derived' }
      })
    });

    expect(row.getAttribute('data-route')).toBe('unset');
  });

  test('draws no color attribute without workflow material', () => {
    const row = renderRow({ lane: 'queue', done: false, workflow: null });

    expect(row.hasAttribute('data-route')).toBe(false);
    expect(row.classList.contains('worker-mini--route-bg')).toBe(false);
  });

  test('leaves the external session row on its own state background', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      external: true,
      workflow: workflowOf('quick_fix')
    });

    expect(row.classList.contains('worker-mini--external')).toBe(true);
    expect(row.classList.contains('worker-mini--route-bg')).toBe(false);
    expect(row.getAttribute('data-route')).toBe('quick_fix');
  });

  test('tints a done row and keeps its dimming class', () => {
    const row = renderRow({ workflow: workflowOf('full_plan') });

    expect(row.classList.contains('worker-mini--done')).toBe(true);
    expect(row.classList.contains('worker-mini--route-bg')).toBe(true);
  });

  test('keeps the filter-mismatch class alongside the tint', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      filter_match: false,
      workflow: workflowOf('unset')
    });

    expect(row.classList.contains('is-dimmed')).toBe(true);
    expect(row.classList.contains('worker-mini--route-bg')).toBe(true);
  });

  test('tints a neutral candidate card', () => {
    const card = renderCandidate({});

    expect(card.getAttribute('data-route')).toBe('quick_fix');
    expect(card.classList.contains('worker-card--route-bg')).toBe(true);
  });

  test('tints a worker-ineligible candidate like any placeable card', () => {
    const card = renderCandidate({ worker_ineligible: true });

    expect(card.classList.contains('worker-card--ineligible')).toBe(false);
    expect(card.classList.contains('worker-card--route-bg')).toBe(true);
  });
});

describe('quick_fix self-review 칩 (UI-r7or §5.1)', () => {
  const STAGES = {
    impl: { fill: 'none', glyph: null, stale: false },
    close: { fill: 'none', glyph: null, stale: false }
  };

  /**
   * @param {any} quick_fix_review
   * @returns {HTMLElement}
   */
  function renderReviewCard(quick_fix_review) {
    return renderCandidate({
      workflow: /** @type {any} */ ({
        route: 'quick_fix',
        route_source: 'explicit',
        stages: STAGES,
        ...(quick_fix_review === undefined ? {} : { quick_fix_review })
      })
    });
  }

  test('draws the reviewed chip when the receipt matches the body', () => {
    const card = renderReviewCard({
      state: 'reviewed',
      missing: [],
      digest: '3f9a21c4b0e7'
    });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__qfr')
    );

    expect(chip.textContent?.trim()).toBe('리뷰 ✓');
    expect(chip.classList.contains('worker-card__qfr--reviewed')).toBe(true);
  });

  test('draws the stale chip when the body moved past the receipt', () => {
    const card = renderReviewCard({
      state: 'stale',
      missing: [],
      digest: '8c1d40ffab52'
    });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__qfr')
    );

    expect(chip.textContent?.trim()).toBe('리뷰 stale');
    expect(chip.classList.contains('worker-card__qfr--stale')).toBe(true);
  });

  test('draws the chip on the shared ctl-chip base', () => {
    const card = renderReviewCard({
      state: 'stale',
      missing: [],
      digest: null
    });

    expect(
      card.querySelector('.worker-card__qfr')?.classList.contains('ctl-chip')
    ).toBe(true);
  });

  test('draws no chip when no receipt was observed', () => {
    const card = renderReviewCard({
      state: 'unreviewed',
      missing: [],
      digest: null
    });

    expect(card.querySelector('.worker-card__qfr')).toBeNull();
  });

  test('draws no chip when the projection cannot judge', () => {
    const card = renderReviewCard({
      state: 'unknown',
      missing: [],
      digest: null
    });

    expect(card.querySelector('.worker-card__qfr')).toBeNull();
  });

  test('draws no chip when the workflow carries no judgement at all', () => {
    const card = renderReviewCard(undefined);

    expect(card.querySelector('.worker-card__qfr')).toBeNull();
  });

  test('leads the reviewed tooltip with the matching-body sentence', () => {
    const card = renderReviewCard({
      state: 'reviewed',
      missing: [],
      digest: '3f9a21c4b0e7'
    });

    expect(card.querySelector('.worker-card__qfr')?.getAttribute('title')).toBe(
      'quick_fix self-review 영수증이 지금 본문과 일치합니다'
    );
  });

  test('appends the missing list under the state sentence', () => {
    const card = renderReviewCard({
      state: 'stale',
      missing: ['section:출처/배경', 'scope:undeclared'],
      digest: '8c1d40ffab52'
    });

    expect(card.querySelector('.worker-card__qfr')?.getAttribute('title')).toBe(
      [
        'quick_fix self-review 영수증이 지금 본문과 다릅니다',
        'section:출처/배경',
        'scope:undeclared'
      ].join('\n')
    );
  });

  test('keeps the receipt string out of the tooltip', () => {
    const card = renderReviewCard({
      state: 'stale',
      missing: [],
      digest: '8c1d40ffab52'
    });

    expect(
      card.querySelector('.worker-card__qfr')?.getAttribute('title')
    ).not.toContain('8c1d40ffab52');
  });

  test('says the same thing on the monitor runnable lane as on the worker lane', () => {
    const review = {
      state: 'stale',
      missing: ['baseline_red'],
      digest: '8c1d40ffab52'
    };
    const workflow = /** @type {any} */ ({
      route: 'quick_fix',
      route_source: 'explicit',
      stages: STAGES,
      quick_fix_review: review
    });

    const worker_card = renderCandidate({ lane: 'candidate', workflow });
    const worker_chip = /** @type {HTMLElement} */ (
      worker_card.querySelector('.worker-card__qfr')
    );
    const worker_title = worker_chip.getAttribute('title');
    const worker_text = worker_chip.textContent?.trim();
    const monitor_card = renderCandidate({
      lane: 'runnable',
      workspace_name: 'beads-ui',
      root_dir: '/repo',
      workflow
    });
    const monitor_chip = /** @type {HTMLElement} */ (
      monitor_card.querySelector('.worker-card__qfr')
    );

    expect(monitor_chip.getAttribute('title')).toBe(worker_title);
    expect(monitor_chip.textContent?.trim()).toBe(worker_text);
  });
});

describe('quick_fix self-review 칩 자리 (UI-251y §3.2)', () => {
  /**
   * @param {'reviewed'|'stale'} state
   * @returns {any}
   */
  function reviewWorkflow(state) {
    return {
      route: 'quick_fix',
      route_source: 'explicit',
      stages: {
        impl: { fill: 'none', glyph: null, stale: false },
        close: { fill: 'none', glyph: null, stale: false }
      },
      quick_fix_review: { state, missing: [], digest: 'a1b2c3d4e5f6' }
    };
  }

  test('draws no chip cluster wrapper in the head', () => {
    const card = renderCandidate({});

    expect(card.querySelector('.worker-card__wfchips')).toBeNull();
  });

  test('keeps the review chip in the head and the route chip out of it', () => {
    const card = renderCandidate({
      workflow: /** @type {any} */ (reviewWorkflow('reviewed'))
    });
    const head = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__head')
    );

    expect(head.querySelector('.worker-card__qfr')?.textContent?.trim()).toBe(
      '리뷰 ✓'
    );
    expect(head.querySelector('.ctl-chip--route')).toBeNull();
    expect(card.querySelector('.worker-chips .ctl-chip--route')).not.toBeNull();
  });

  test('places the review chip at the end of the left group', () => {
    const card = renderCandidate({
      draggable: false,
      worker_ineligible: true,
      workflow: /** @type {any} */ (reviewWorkflow('stale'))
    });
    const head = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__head')
    );

    // 속성 칩 묶음이 머리줄 왼쪽 묶음의 끝이고, 리뷰 칩은 그 묶음의 끝이다
    // (UI-refs §3.2).
    const kids = Array.from(head.children).map((el) => el.className);
    const attrs = Array.from(
      head.querySelector('.worker-attrs')?.children || [],
      (el) => el.className
    );

    expect(attrs.findIndex((c) => c.includes('worker-card__qfr'))).toBe(
      attrs.findIndex((c) => c.includes('worker-card__ineligible')) + 1
    );
    expect(attrs.at(-1)).toContain('worker-card__qfr');
    expect(kids.at(-1)).toContain('worker-attrs');
  });

  test('keeps every judgement out of the drag and queue eligibility', () => {
    const states = ['reviewed', 'stale', 'unreviewed', 'unknown'];

    const verdicts = states.map((state) => {
      const card = renderCandidate({
        workflow: /** @type {any} */ ({
          route: 'quick_fix',
          route_source: 'explicit',
          stages: {
            impl: { fill: 'none', glyph: null, stale: false },
            close: { fill: 'none', glyph: null, stale: false }
          },
          quick_fix_review: { state, missing: [], digest: null }
        })
      });
      const place = /** @type {HTMLButtonElement} */ (
        card.querySelector('.worker-card__place')
      );
      return [card.getAttribute('draggable'), place.disabled];
    });

    expect(verdicts).toEqual([
      ['true', false],
      ['true', false],
      ['true', false],
      ['true', false]
    ]);
  });
});

describe('quickFixReviewChipTemplate (UI-r7or §5.1)', () => {
  test('draws nothing without a workflow', () => {
    render(quickFixReviewChipTemplate(null), mount);

    expect(mount.querySelector('.worker-card__qfr')).toBeNull();
  });

  test('draws nothing when the workflow carries no judgement', () => {
    render(
      quickFixReviewChipTemplate(/** @type {any} */ ({ route: 'quick_fix' })),
      mount
    );

    expect(mount.querySelector('.worker-card__qfr')).toBeNull();
  });

  test('decides the chip from the judgement alone', () => {
    const review = {
      state: 'stale',
      missing: ['scope:undeclared'],
      digest: 'ff00ff00ff00'
    };
    /**
     * @param {any} workflow
     * @returns {string}
     */
    function chipShape(workflow) {
      render(quickFixReviewChipTemplate(workflow), mount);
      const chip = /** @type {HTMLElement} */ (
        mount.querySelector('.worker-card__qfr')
      );
      return `${chip.className}|${chip.getAttribute('title')}|${chip.textContent?.trim()}`;
    }

    const pinned = chipShape({
      route: 'quick_fix',
      route_source: 'explicit',
      stages: {},
      quick_fix_review: review
    });
    const derived = chipShape({
      chips: { route: 'quick_fix', route_source: 'derived' },
      quick_fix_review: review
    });

    expect(pinned).toContain('worker-card__qfr--stale');
    expect(derived).toBe(pinned);
  });
});

describe('waiting row route chip (UI-yrzu §7.2)', () => {
  const WORKFLOW = {
    route: 'spec_backed',
    chips: { route: 'spec_backed', route_source: 'explicit' }
  };

  // 좌표 칩은 정체성 줄을 떠나 슬롯 5 줄로 갔다 (UI-251y §3.3).
  test('draws the chip in the coordinate row of a waiting row, not the line', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true,
      workflow: /** @type {any} */ (WORKFLOW)
    });

    expect(
      row.querySelector('.worker-chips .ctl-chip--route')?.textContent
    ).toBe('spec_backed');
    expect(row.querySelector('.worker-mini__head .ctl-chip--route')).toBeNull();
  });

  test('draws the chip on a PR 대기 card variant', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: true,
      draggable: false,
      workflow: /** @type {any} */ (WORKFLOW)
    });

    expect(
      row.querySelector('.worker-chips .ctl-chip--route')?.textContent
    ).toBe('spec_backed');
    expect(row.querySelector('.worker-mini__head .ctl-chip--route')).toBeNull();
  });

  test('draws the chip on a REVISE 파킹 card variant', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      draggable: true,
      revise_action: true,
      workflow: /** @type {any} */ (WORKFLOW)
    });

    expect(
      row.querySelector('.worker-chips .ctl-chip--route')?.textContent
    ).toBe('spec_backed');
    expect(row.querySelector('.worker-mini__head .ctl-chip--route')).toBeNull();
  });

  test('draws no chip on a waiting row without a workflow', () => {
    const row = renderRow({ lane: 'queue', done: false, draggable: true });

    expect(row.querySelector('.ctl-chip--route')).toBeNull();
  });

  test('draws the chip on the slot 5 line of a worker done row', () => {
    const row = renderRow({ workflow: /** @type {any} */ (WORKFLOW) });

    expect(
      row.querySelector('.worker-mini__row3 .ctl-chip--route')?.textContent
    ).toBe('spec_backed');
  });

  test('draws the chip on the slot 5 line of a three-line done row', () => {
    const row = renderRow({
      done_layout: 'three_line',
      workflow: /** @type {any} */ (WORKFLOW)
    });

    expect(
      row.querySelector('.worker-mini__row3 .ctl-chip--route')?.textContent
    ).toBe('spec_backed');
  });

  test('draws no chip on a done row whose workflow is missing', () => {
    const row = renderRow({ done_layout: 'three_line' });

    expect(row.querySelector('.ctl-chip--route')).toBeNull();
  });
});

describe('candidate card stepper doc cells (UI-ajkn §5)', () => {
  const CANDIDATE = /** @type {any} */ ({
    id: 'UI-d1',
    title: '문서 셀',
    lane: 'candidate',
    draggable: true,
    workflow: {
      route: 'spec_backed',
      stages: {
        spec: {
          fill: 'full',
          glyph: null,
          stale: false,
          doc: { path: 'docs/spec.md', missing_state: null }
        },
        impl: { fill: 'none', glyph: null, stale: false },
        pr: { fill: 'none', glyph: null, stale: false },
        merge: { fill: 'none', glyph: null, stale: false }
      }
    }
  });

  test('renders a static stepper without an onOpenDoc option', () => {
    render(candidateCard(CANDIDATE), mount);

    expect(mount.querySelector('.seg--doc')).toBeNull();
  });

  test('passes onOpenDoc through to the stepper cell', () => {
    const onOpenDoc = vi.fn();

    render(candidateCard(CANDIDATE, null, { onOpenDoc }), mount);
    /** @type {HTMLElement} */ (mount.querySelector('.seg--doc')).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );

    expect(onOpenDoc).toHaveBeenCalledTimes(1);
    expect(onOpenDoc.mock.calls[0][1]).toEqual({
      path: 'docs/spec.md',
      missing_state: null
    });
  });

  test('keeps the click from reaching the delegated card handler', () => {
    const delegated = vi.fn();
    render(candidateCard(CANDIDATE, null, { onOpenDoc: vi.fn() }), mount);
    mount.addEventListener('click', delegated);

    /** @type {HTMLElement} */ (mount.querySelector('.seg--doc')).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );

    expect(delegated).not.toHaveBeenCalled();
  });

  test('paneTemplate forwards its onOpenDoc to candidate cards', () => {
    const onOpenDoc = vi.fn();

    render(
      paneTemplate({
        id: 'p',
        lane: 'candidate',
        title: '후보',
        items: [CANDIDATE],
        onOpenDoc
      }),
      mount
    );
    /** @type {HTMLElement} */ (mount.querySelector('.seg--doc')).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );

    expect(onOpenDoc).toHaveBeenCalledTimes(1);
  });
});

describe('pane shelves (UI-l0b7)', () => {
  test.each(/** @type {const} */ (['candidate', 'pr_wait']))(
    'places the %s shelf after controls and before the first card',
    (lane) => {
      render(
        paneTemplate({
          id: 'shelf-pane',
          lane,
          title: '레인',
          items: [{ id: 'UI-card', title: '카드', lane, draggable: false }],
          controls: html`<div class="probe-controls"></div>`,
          shelf: html`<details class="probe-shelf"></details>`
        }),
        mount
      );

      const body = /** @type {HTMLElement} */ (
        mount.querySelector('.worker-pane__body')
      );

      expect(body.previousElementSibling?.className).toBe('probe-controls');
      expect(body.firstElementChild?.className).toBe('probe-shelf');
      expect(body.children[1].getAttribute('data-bead-id')).toBe('UI-card');
    }
  );

  test('places the shelf before a custom lane body', () => {
    render(
      paneTemplate({
        id: 'shelf-pane',
        lane: 'pr_wait',
        title: 'PR 대기',
        items: [],
        body: html`<div class="probe-card"></div>`,
        shelf: html`<details class="probe-shelf"></details>`
      }),
      mount
    );

    expect(
      Array.from(
        mount.querySelectorAll('.worker-pane__body > *'),
        (el) => el.className
      )
    ).toEqual(['probe-shelf', 'probe-card']);
  });

  test('places the shelf before the empty lane message', () => {
    render(
      paneTemplate({
        id: 'shelf-pane',
        lane: 'candidate',
        title: '후보',
        items: [],
        empty: '후보 없음',
        shelf: html`<details class="probe-shelf"></details>`
      }),
      mount
    );

    expect(
      Array.from(
        mount.querySelectorAll('.worker-pane__body > *'),
        (el) => el.className
      )
    ).toEqual(['probe-shelf', 'worker-pane__empty']);
  });
});

describe('collapsible pane header (UI-5ksp §4.4)', () => {
  /**
   * @param {Record<string, any>} [extra]
   * @returns {HTMLElement}
   */
  function renderPane(extra = {}) {
    render(
      paneTemplate(
        /** @type {any} */ ({
          id: 'worker-pane-done',
          lane: 'done',
          title: '완료',
          items: [],
          collapsible: true,
          ...extra
        })
      ),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-pane'));
  }

  test('renders header_row as the pane child right after the header', () => {
    const pane = renderPane({
      header_row: html`<div class="probe-row"></div>`
    });

    const children = Array.from(pane.children).filter(
      (el) => el.nodeType === 1
    );

    expect(children[0].classList.contains('worker-pane__hd')).toBe(true);
    expect(children[1].classList.contains('probe-row')).toBe(true);
  });

  test('drops header_row on a collapsed pane', () => {
    const pane = renderPane({
      collapsed: true,
      header_row: html`<div class="probe-row"></div>`
    });

    expect(pane.querySelector('.probe-row')).toBe(null);
  });

  test('renders the toggle as a button inside the header, not as the header', () => {
    const pane = renderPane();

    const toggle = pane.querySelector(
      '.worker-pane__hd > .worker-pane__toggle'
    );

    expect(toggle?.tagName).toBe('BUTTON');
    expect(toggle?.getAttribute('data-lane')).toBe('done');
  });

  test('reports the expanded state on the toggle', () => {
    const pane = renderPane();

    expect(
      pane.querySelector('.worker-pane__toggle')?.getAttribute('aria-expanded')
    ).toBe('true');
  });

  test('reports the collapsed state on the toggle', () => {
    const pane = renderPane({ collapsed: true });

    expect(
      pane.querySelector('.worker-pane__toggle')?.getAttribute('aria-expanded')
    ).toBe('false');
  });

  test('stands the header control beside the toggle rather than inside it', () => {
    const pane = renderPane({
      header_control: html`<select class="worker-done-range"></select>`
    });

    const control = pane.querySelector('.worker-done-range');

    expect(control?.parentElement?.classList.contains('worker-pane__hd')).toBe(
      true
    );
    expect(control?.closest('.worker-pane__toggle')).toBeNull();
  });

  test('drops the header control while the pane is collapsed', () => {
    const pane = renderPane({
      collapsed: true,
      header_control: html`<select class="worker-done-range"></select>`
    });

    expect(pane.querySelector('.worker-done-range')).toBeNull();
  });

  test('draws neither controls nor body while the pane is collapsed', () => {
    const pane = renderPane({
      collapsed: true,
      controls: html`<div class="worker-filter"></div>`,
      body: html`<div class="worker-rungrid"></div>`
    });

    expect(pane.querySelector('.worker-filter')).toBeNull();
    expect(pane.querySelector('.worker-pane__body')).toBeNull();
  });

  test('previews the first row only while collapsed', () => {
    const pane = renderPane({ collapsed: true, preview: '첫 행' });

    expect(pane.querySelector('.worker-pane__preview')?.textContent).toBe(
      '첫 행'
    );
  });

  test('counts the items when no count is handed in', () => {
    const pane = renderPane({
      items: [{ id: 'UI-c1', title: 'a', lane: 'done', done: true }]
    });

    expect(pane.querySelector('.worker-pane__count')?.textContent).toBe('1');
  });

  test('prefers the explicit count over the item length', () => {
    const pane = renderPane({ items: [], count: 4 });

    expect(pane.querySelector('.worker-pane__count')?.textContent).toBe('4');
  });
});

describe('waitBody (UI-5ksp §4.2)', () => {
  test('omits slot elements without eligible repos', () => {
    const wait = renderWait();

    expect(wait.querySelector('.worker-wait__slots')).toBeNull();
  });

  test.each(['', 'repo-a'])(
    'renders slot usage and saturation while collapsed (name=%s)',
    (name) => {
      const wait = renderWait({
        parallel: {
          rows: [],
          count: 0,
          collapsed: true,
          slots: [{ root_dir: '/repo', name, live: 3, cap: 2, saturated: true }]
        }
      });
      const slot = wait.querySelector('.worker-wait__slots');

      expect(slot?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        `${name || '슬롯'} 3/2 ⚠`
      );
      expect(slot?.classList.contains('worker-wait__slots--warn')).toBe(true);
      expect(slot?.getAttribute('title')).toBe(
        '실행 중 3 / 슬롯 2 — 슬롯이 빌 때까지 이 레포의 병렬 항목은 나가지 않는다'
      );
      expect(slot?.previousElementSibling?.className).toBe(
        'worker-wait__area-count'
      );
    }
  );

  /**
   * @param {Record<string, any>} [model]
   * @returns {HTMLElement}
   */
  function renderWait(model = {}) {
    render(
      waitBody(
        /** @type {any} */ ({
          parallel: { rows: [], count: 0, collapsed: false },
          serial: { lanes: [], collapsed: false },
          ...model
        })
      ),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-wait'));
  }

  /**
   * @param {Record<string, any>} [lane]
   */
  function serialLane(lane = {}) {
    return {
      id: 's1',
      title: '직렬 1',
      rows: [],
      count: 0,
      empty: true,
      ...lane
    };
  }

  test('draws one parallel area and one serial area', () => {
    const wait = renderWait();

    expect(
      wait
        .querySelector('.worker-wait__area--parallel')
        ?.getAttribute('data-area')
    ).toBe('parallel');
    expect(
      wait
        .querySelector('.worker-wait__area--serial')
        ?.getAttribute('data-area')
    ).toBe('serial');
  });

  test('marks a collapsed area and drops its body', () => {
    const wait = renderWait({
      parallel: { rows: [], count: 2, collapsed: true }
    });

    const area = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__area--parallel')
    );

    expect(area.classList.contains('is-collapsed')).toBe(true);
    expect(area.querySelector('.worker-wait__area-body')).toBeNull();
  });

  test('carries the area toggle state on its button', () => {
    const wait = renderWait({
      serial: { lanes: [], collapsed: true }
    });

    const toggle = wait.querySelector(
      '.worker-wait__area--serial .worker-wait__area-hd button[data-area]'
    );

    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  });

  test('counts the parallel rows in the area header', () => {
    const wait = renderWait({
      parallel: {
        rows: [html`<div class="row"></div>`],
        count: 7,
        collapsed: false
      }
    });

    expect(wait.querySelector('.worker-wait__area-count')?.textContent).toBe(
      '7'
    );
  });

  test('says the parallel area is empty when it has no rows', () => {
    const wait = renderWait();

    expect(
      wait.querySelector('.worker-wait__area-body .worker-pane__empty')
        ?.textContent
    ).toContain('비어 있음 — 드래그로 배치');
  });

  test('omits the parallel drop attributes when no coordinates are handed in', () => {
    const wait = renderWait();

    const body = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__area-body')
    );

    expect(body.hasAttribute('data-drop')).toBe(false);
    expect(body.hasAttribute('data-root-dir')).toBe(false);
  });

  test('writes the parallel drop attributes the caller hands in', () => {
    const wait = renderWait({
      parallel: {
        rows: [],
        count: 0,
        collapsed: false,
        drop: { drop: 'parallel' }
      }
    });

    expect(
      wait.querySelector('.worker-wait__area-body')?.getAttribute('data-drop')
    ).toBe('parallel');
  });

  test('renders each serial lane as a pane inside a lane wrapper', () => {
    const wait = renderWait({
      serial: {
        lanes: [serialLane({ empty: false, count: 2 })],
        collapsed: false
      }
    });

    const pane = wait.querySelector('.worker-wait__lane > .worker-pane');

    expect(pane?.id).toBe('worker-pane-lane-s1');
    expect(pane?.getAttribute('data-lane')).toBe('s1');
    expect(pane?.querySelector('.worker-pane__count')?.textContent).toBe('2');
  });

  test('marks an empty serial lane and gives it a one-line hint', () => {
    const wait = renderWait({
      serial: { lanes: [serialLane()], collapsed: false }
    });

    const lane = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__lane')
    );

    expect(lane.classList.contains('worker-wait__lane--empty')).toBe(true);
    expect(lane.querySelector('.worker-wait__hint')?.textContent).toBe(
      '직렬 1 · 비어 있음'
    );
  });

  test('draws no hint for a serial lane that has rows', () => {
    const wait = renderWait({
      serial: {
        lanes: [
          serialLane({
            empty: false,
            count: 1,
            rows: [html`<div class="r"></div>`]
          })
        ],
        collapsed: false
      }
    });

    expect(wait.querySelector('.worker-wait__hint')).toBeNull();
  });

  test('says an empty serial pane takes dragged rows', () => {
    const wait = renderWait({
      serial: { lanes: [serialLane()], collapsed: false }
    });

    expect(
      wait.querySelector('.worker-wait__rows .worker-pane__empty')?.textContent
    ).toContain('비어 있음 — 행을 여기로 드래그');
  });

  test('writes the serial row drop attributes the caller hands in', () => {
    const wait = renderWait({
      serial: {
        lanes: [
          serialLane({
            drop: {
              drop: 'repo-serial',
              root_dir: '/r',
              lane_id: 'l1',
              lane_length: '3'
            }
          })
        ],
        collapsed: false
      }
    });

    const rows = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__rows')
    );

    expect(rows.getAttribute('data-drop')).toBe('repo-serial');
    expect(rows.getAttribute('data-root-dir')).toBe('/r');
    expect(rows.getAttribute('data-lane-id')).toBe('l1');
    expect(rows.getAttribute('data-lane-length')).toBe('3');
  });

  test('omits the serial row drop attributes when the caller hands in none', () => {
    const wait = renderWait({
      serial: { lanes: [serialLane()], collapsed: false }
    });

    const rows = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__rows')
    );

    expect(rows.hasAttribute('data-lane-id')).toBe(false);
    expect(rows.hasAttribute('data-lane-length')).toBe(false);
  });

  test('draws the occupancy badge in the pane header', () => {
    const wait = renderWait({
      serial: {
        lanes: [serialLane({ badge: 'UI-a1', held: true })],
        collapsed: false
      }
    });

    const badge = wait.querySelector('.worker-lane__badge');

    expect(badge?.textContent).toBe('UI-a1');
    expect(badge?.classList.contains('worker-lane__badge--held')).toBe(true);
  });

  test('draws no badge for a lane that has none', () => {
    const wait = renderWait({
      serial: { lanes: [serialLane()], collapsed: false }
    });

    expect(wait.querySelector('.worker-lane__badge')).toBeNull();
  });

  test('stands the lane header control beside the badge', () => {
    const wait = renderWait({
      serial: {
        lanes: [
          serialLane({
            badge: 'UI-a1',
            header_control: html`<button class="mon2-sec__worker"></button>`
          })
        ],
        collapsed: false
      }
    });

    expect(
      wait.querySelector('.worker-pane__hd .mon2-sec__worker')
    ).not.toBeNull();
  });

  test('warns about a dependency cycle under the lane pane', () => {
    const wait = renderWait({
      serial: { lanes: [serialLane({ cycle: true })], collapsed: false }
    });

    expect(wait.querySelector('.worker-lane__cycle')?.textContent).toContain(
      'blocks 순환 감지'
    );
  });

  test('renders the after slot last inside the lane wrapper', () => {
    const wait = renderWait({
      serial: {
        lanes: [
          serialLane({ after: html`<div class="cross-wait">상호 정지</div>` })
        ],
        collapsed: false
      }
    });

    const lane = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__lane')
    );

    expect(lane.querySelector('.cross-wait')).not.toBeNull();
    expect(lane.lastElementChild?.className).toBe('cross-wait');
  });

  test('puts the extra panes before the serial lanes', () => {
    const wait = renderWait({
      serial: {
        lanes: [serialLane()],
        collapsed: false,
        extra_panes: [html`<div class="chain-lane"></div>`]
      }
    });

    const body = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__area--serial .worker-wait__area-body')
    );
    const marks = Array.from(body.children).map((el) => el.className);

    expect(marks.indexOf('chain-lane')).toBeLessThan(
      marks.findIndex((c) => c.startsWith('worker-wait__lane'))
    );
  });

  test('draws the serial notice above everything in the area body', () => {
    const wait = renderWait({
      serial: {
        lanes: [],
        collapsed: false,
        notice: html`<div class="unreadable">읽을 수 없음</div>`
      }
    });

    const body = /** @type {HTMLElement} */ (
      wait.querySelector('.worker-wait__area--serial .worker-wait__area-body')
    );

    expect(body.firstElementChild?.className).toBe('unreadable');
  });
});

describe('슬롯 4 두 줄 (UI-8x90 §4.1)', () => {
  /**
   * @param {Partial<import('./lanes.js').DependencyChips>} chips
   * @returns {HTMLElement}
   */
  function renderChips(chips) {
    render(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-me',
          title: '칩',
          lane: 'queue',
          draggable: false,
          dependency_chips: chips
        })
      ),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-mini'));
  }

  /**
   * @param {HTMLElement} row
   * @param {'primary'|'secondary'} which
   * @returns {HTMLElement}
   */
  function lineOf(row, which) {
    return /** @type {HTMLElement} */ (
      row.querySelector(`.worker-deps--${which}`)
    );
  }

  /**
   * @param {HTMLElement} line
   * @returns {string[]}
   */
  function kindsOf(line) {
    return Array.from(
      line.children,
      (chip) =>
        chip.className
          .split(' ')
          .find((cls) => cls.startsWith('worker-dep--')) || ''
    );
  }

  test('splits the slot into an 의존 line and an 정보 line', () => {
    const row = renderChips({
      predecessors: [{ id: 'UI-p', label: '⛓ UI-p' }],
      released: [{ id: 'UI-r', label: '🔓 UI-r' }]
    });

    expect(kindsOf(lineOf(row, 'primary'))).toEqual(['worker-dep--pred']);
    expect(kindsOf(lineOf(row, 'secondary'))).toEqual(['worker-dep--released']);
  });

  test('sorts each 묶음 by id', () => {
    const row = renderChips({
      predecessors: [
        { id: 'UI-p2', label: '⛓ UI-p2' },
        { id: 'UI-p1', label: '⛓ UI-p1' }
      ],
      dependents: [
        { id: 'UI-s2', label: '→ UI-s2' },
        { id: 'UI-s1', label: '→ UI-s1' }
      ]
    });

    expect(
      Array.from(lineOf(row, 'primary').children, (chip) => chip.textContent)
    ).toEqual(['⛓ UI-p1', '⛓ UI-p2', '→ UI-s1', '→ UI-s2']);
  });

  test('deduplicates only equivalent chips within one relationship and repository', () => {
    const first = {
      id: 'UI-1',
      label: '⛓ UI-1',
      root_dir: '/one',
      openable: true
    };

    const row = renderChips({
      predecessors: [first, { ...first }, { ...first, root_dir: '/two' }],
      overlaps: [
        {
          id: first.id,
          root_dir: '/one',
          title: '겹침',
          location_label: '대기',
          prefixes: ['app']
        }
      ]
    });

    expect(
      Array.from(row.querySelectorAll('.worker-dep__open'), (chip) =>
        chip.getAttribute('data-root-dir')
      )
    ).toEqual(['/one', '/two', '/one']);
  });

  test('keeps the 해제 칩 in the closed_at order the projection gave', () => {
    const row = renderChips({
      released: [
        { id: 'UI-r2', label: '🔓 UI-r2' },
        { id: 'UI-r1', label: '🔓 UI-r1' }
      ]
    });

    expect(
      Array.from(lineOf(row, 'secondary').children, (chip) => chip.textContent)
    ).toEqual(['🔓 UI-r2', '🔓 UI-r1']);
  });

  test('orders the 정보 line 해제 → 겹침 → scope 없음', () => {
    const row = renderChips({
      scope_missing: true,
      overlaps: [
        {
          id: 'UI-o',
          title: '상대',
          location_label: '#1',
          prefixes: ['server/worker']
        }
      ],
      released: [{ id: 'UI-r', label: '🔓 UI-r' }]
    });

    expect(kindsOf(lineOf(row, 'secondary'))).toEqual([
      'worker-dep--released',
      'worker-dep--overlap',
      'worker-dep--muted'
    ]);
  });

  test('draws the 의존 line alone when only it has material', () => {
    const row = renderChips({
      predecessors: [{ id: 'UI-p', label: '⛓ UI-p' }]
    });

    expect(lineOf(row, 'secondary')).toBeNull();
  });

  test('draws the 정보 line alone when only it has material', () => {
    const row = renderChips({ scope_missing: true });

    expect(lineOf(row, 'primary')).toBeNull();
  });

  test('draws neither line without material', () => {
    const row = renderChips({});

    expect(row.querySelector('.worker-deps')).toBeNull();
  });
});

describe('열리는 칩 네 종 (UI-8x90 §4.2·§4.3)', () => {
  /**
   * @param {Partial<import('./lanes.js').DependencyChips>} chips
   * @param {string} [lane]
   * @returns {HTMLElement}
   */
  function renderChips(chips, lane = 'queue') {
    render(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-me',
          title: '칩',
          lane,
          draggable: false,
          dependency_chips: chips
        })
      ),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-mini'));
  }

  /**
   * @param {number} count
   * @returns {import('./lanes.js').OverlapChip[]}
   */
  function overlaps(count) {
    return Array.from({ length: count }, (_, index) => ({
      id: `UI-o${index + 1}`,
      title: `상대 ${index + 1}`,
      location_label: '#1',
      prefixes: ['server/worker']
    }));
  }

  test('draws one 후속 chip per id with the glyph label', () => {
    const row = renderChips({
      dependents: [
        { id: 'UI-s1', label: '→ UI-s1', openable: true },
        { id: 'UI-s2', label: '→ UI-s2', openable: true }
      ]
    });

    expect(
      Array.from(row.querySelectorAll('.worker-dep--dependents'), (chip) =>
        chip.textContent?.trim()
      )
    ).toEqual(['→ UI-s1', '→ UI-s2']);
  });

  test('makes an openable 후속 chip the same button as a 선행 one', () => {
    const row = renderChips({
      dependents: [
        {
          id: 'UI-s1',
          label: '→ UI-s1',
          openable: true,
          root_dir: '/repo/b'
        }
      ]
    });

    const button = /** @type {HTMLElement} */ (
      row.querySelector('.worker-dep--dependents.worker-dep__open')
    );

    expect(button.tagName).toBe('BUTTON');
    expect(button.dataset.depId).toBe('UI-s1');
    expect(button.dataset.rootDir).toBe('/repo/b');
  });

  test('leaves an unopenable 후속 chip a span', () => {
    const row = renderChips({
      dependents: [{ id: 'B-9', label: '→ B-9', foreign: true }]
    });

    const chip = /** @type {HTMLElement} */ (
      row.querySelector('.worker-dep--dependents')
    );

    expect(chip.tagName).toBe('SPAN');
    expect(row.querySelector('.worker-dep__open')).toBeNull();
  });

  test('toggles separate overlap groups without activating the card or losing dependency links', () => {
    const [normal, priority, broad, independent] = overlaps(4);
    priority.emphasis = 'priority';
    broad.emphasis = 'broad';
    independent.emphasis = 'independent';
    const row = renderChips({
      predecessors: [{ id: 'P', label: '⛓ P', openable: true }],
      overlaps: [normal, priority, broad, broad, independent]
    });
    const card = vi.fn();
    row.addEventListener('click', card);
    row.addEventListener('keydown', card);

    const [wide, free] = Array.from(
      row.querySelectorAll('button[aria-expanded]')
    );
    wide.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    /** @type {HTMLElement} */ (wide).click();

    expect(card).not.toHaveBeenCalled();
    expect(wide.getAttribute('aria-expanded')).toBe('true');
    expect(free.getAttribute('aria-expanded')).toBe('false');
    expect(free.textContent).toContain('독립 1건');
    expect(wide.textContent).toContain('넓은 범위 1건');
    expect(
      Array.from(row.querySelectorAll('[data-dep-id]'))
        .filter((el) => !el.closest('[hidden]'))
        .map((el) => el.getAttribute('data-dep-id'))
    ).toEqual(['P', 'UI-o2', 'UI-o1', 'UI-o3']);
    const link = /** @type {HTMLButtonElement} */ (
      wide.nextElementSibling?.querySelector('button')
    );
    expect(link.title).toContain('server/worker');
    link.click();
    expect(card).toHaveBeenCalledTimes(1);
    /** @type {HTMLElement} */ (wide).click();
    expect(link.closest('[hidden]')).not.toBeNull();
  });

  test('makes the 겹침 chip an openable button', () => {
    const row = renderChips({ overlaps: overlaps(1) });

    const chip = /** @type {HTMLElement} */ (
      row.querySelector('.worker-dep--overlap')
    );

    expect(chip.tagName).toBe('BUTTON');
    expect(chip.classList.contains('worker-dep__open')).toBe(true);
    expect(chip.dataset.depId).toBe('UI-o1');
    expect(chip.textContent?.trim()).toBe('⧉ UI-o1');
  });

  test('carries the counterpart repo on the 겹침 chip', () => {
    const row = renderChips({
      overlaps: [
        {
          id: 'UI-o1',
          title: '상대',
          location_label: '#1',
          prefixes: ['server/worker'],
          root_dir: '/repo/b'
        }
      ]
    });

    expect(
      /** @type {HTMLElement} */ (row.querySelector('.worker-dep--overlap'))
        .dataset.rootDir
    ).toBe('/repo/b');
  });

  test('lists the overlapping paths under the 위치 line in the tooltip', () => {
    const row = renderChips({
      overlaps: [
        {
          id: 'UI-o1',
          title: '상대',
          location_label: '#1',
          prefixes: ['app/views', 'server/worker']
        }
      ]
    });

    expect(
      row.querySelector('.worker-dep--overlap')?.getAttribute('title')
    ).toBe('겹침 · #1\napp/views\nserver/worker');
  });

  test('draws every counterpart chip without folding', () => {
    const row = renderChips({ overlaps: overlaps(5) });

    expect(
      Array.from(row.querySelectorAll('.worker-dep--overlap'), (chip) =>
        chip.textContent?.trim()
      )
    ).toEqual(['⧉ UI-o1', '⧉ UI-o2', '⧉ UI-o3', '⧉ UI-o4', '⧉ UI-o5']);
  });

  test('makes an openable 해제 chip a button carrying its owner', () => {
    const row = renderChips({
      released: [
        {
          id: 'B-9',
          label: '🔓 B-9',
          foreign: true,
          openable: true,
          root_dir: '/repo/b'
        }
      ]
    });

    const button = /** @type {HTMLElement} */ (
      row.querySelector('.worker-dep--released.worker-dep__open')
    );

    expect(button.dataset.depId).toBe('B-9');
    expect(button.dataset.rootDir).toBe('/repo/b');
  });

  test('colours a foreign release with the foreign class as well', () => {
    const row = renderChips({
      released: [{ id: 'B-9', label: '🔓 B-9', title: '풀렸다', foreign: true }]
    });

    expect(row.querySelector('.worker-dep--released')?.className).toContain(
      'worker-dep--foreign'
    );
  });

  test('leaves an unopenable release chip a span', () => {
    const row = renderChips({
      released: [{ id: 'B-9', label: '🔓 B-9', foreign: true }]
    });

    expect(row.querySelector('.worker-dep--released')?.tagName).toBe('SPAN');
  });

  test('draws an openable blocked chip as a button', () => {
    const row = renderChips({
      predecessors: [{ id: 'UI-p', label: '⛓ UI-p', openable: true }]
    });

    expect(
      row.querySelector('.worker-dep__open')?.getAttribute('data-dep-id')
    ).toBe('UI-p');
  });

  test('splits openability chip by chip inside one card', () => {
    const row = renderChips({
      predecessors: [
        { id: 'UI-p', label: '⛓ UI-p', openable: true },
        { id: 'x-p', label: '⛓ x-p' }
      ]
    });

    expect(row.querySelectorAll('.worker-dep--pred').length).toBe(2);
    expect(row.querySelectorAll('.worker-dep__open').length).toBe(1);
  });

  test('keeps label, tooltip and colour on a display-only blocked chip', () => {
    const row = renderChips({
      predecessors: [
        {
          id: 'UI-p',
          label: '⛓ UI-p',
          title: '선행 — close될 때까지 출발하지 않는다 (#1)'
        }
      ]
    });

    const chip = /** @type {HTMLElement} */ (
      row.querySelector('.worker-dep--pred')
    );
    expect(chip.textContent?.trim()).toBe('⛓ UI-p');
    expect(chip.getAttribute('title')).toBe(
      '선행 — close될 때까지 출발하지 않는다 (#1)'
    );
  });

  test('adds the foreign class to a blocked chip from another repo', () => {
    const row = renderChips({
      predecessors: [
        { id: 'dotfiles-j8e6', label: '⛓ dotfiles-j8e6', foreign: true }
      ]
    });

    expect(row.querySelector('.worker-dep--pred')?.className).toContain(
      'worker-dep--foreign'
    );
  });

  test('draws the muted chip on a running row too', () => {
    const row = renderChips(
      { overlaps: overlaps(1), scope_missing: true },
      'running'
    );

    expect(row.querySelector('.worker-dep--muted')?.textContent).toContain(
      'scope 없음'
    );
  });

  test('names the declaration hint on the muted chip', () => {
    const row = renderChips({ scope_missing: true });

    expect(row.querySelector('.worker-dep--muted')?.getAttribute('title')).toBe(
      '겹침 판정 불가 — 아티팩트가 있으면 스펙/플랜 front-matter, 없으면 description `## scope`에 선언 필요'
    );
  });

  test('keeps no 겹침 팝오버 markup anywhere (UI-8x90 §4.3)', () => {
    const row = renderChips({ overlaps: overlaps(2) });

    expect(row.querySelector('.mon-overlap__popover')).toBeNull();
    expect(row.querySelector('.mon-overlap__chip')).toBeNull();
    expect(row.querySelector('.mon-overlap__place')).toBeNull();
  });
});

describe('후보 카드 배치 자격 (UI-d13v §6)', () => {
  test('renders a placeable candidate that is not a drag source', () => {
    const card = renderCandidate({ draggable: false, queue_placeable: true });

    expect(card.getAttribute('draggable')).toBe('false');
    expect(
      /** @type {HTMLButtonElement} */ (
        card.querySelector('.worker-card__place')
      ).disabled
    ).toBe(false);
  });

  test('opens the lane menu of a placeable candidate that cannot be dragged', () => {
    const card = renderCandidate(
      { draggable: false, queue_placeable: true },
      { bead_id: 'UI-qf', lanes: [{ id: 'parallel', label: '병렬', count: 3 }] }
    );

    expect(card.querySelector('.worker-card__place-menu')).not.toBeNull();
  });

  test('opens the lane menu for an ineligible candidate', () => {
    const card = renderCandidate(
      {
        draggable: false,
        queue_placeable: true,
        worker_ineligible: true
      },
      { bead_id: 'UI-qf', lanes: [{ id: 'parallel', label: '병렬', count: 3 }] }
    );

    expect(card.querySelector('.worker-card__place-menu')).not.toBeNull();
  });

  test('refuses the button when the projection withholds queue_placeable', () => {
    const card = renderCandidate({ draggable: true, queue_placeable: false });

    expect(
      /** @type {HTMLButtonElement} */ (
        card.querySelector('.worker-card__place')
      ).disabled
    ).toBe(true);
  });
});

describe('miniRow row actions (UI-5ksp §4.6)', () => {
  test.each([
    ['queue', '.worker-mini__head'],
    ['done', '.worker-mini__row1']
  ])('keeps queue operations last in the %s layout', (lane, selector) => {
    const item = {
      id: 'UI-ops',
      title: '대기 조작 위치',
      lane,
      draggable: true,
      reason: '관측 사유'
    };

    render(
      miniRow(/** @type {any} */ (item), {
        actions: queueRowOps(/** @type {any} */ (item), { nudgeable: true })
      }),
      mount
    );

    expect(
      mount
        .querySelector(selector)
        ?.lastElementChild?.classList.contains('worker-mini__rowops')
    ).toBe(true);
  });

  test.each(['mini', 'candidate'])(
    'renders re-review as an identity badge on %s',
    (kind) => {
      const item = /** @type {any} */ ({
        id: 'UI-review',
        title: '재리뷰',
        lane: 'queue',
        rereview_required: true
      });
      const prefix = kind === 'mini' ? 'worker-mini' : 'worker-card';

      render(kind === 'mini' ? miniRow(item) : candidateCard(item), mount);

      expect(
        mount.querySelector(`.${prefix}__head .${prefix}__badge--rereview`)
          ?.textContent
      ).toBe('♻ 재리뷰 필요');
      expect(mount.querySelector(`.${prefix}__reason`)).toBeNull();
    }
  );
  /**
   * @param {Record<string, any>} item
   * @param {Record<string, any>} [options]
   * @returns {HTMLElement}
   */
  function renderWithActions(item, options = {}) {
    render(
      miniRow(/** @type {any} */ (item), /** @type {any} */ (options)),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-mini'));
  }

  test('appends the actions to the head of a waiting row', () => {
    const row = renderWithActions(
      { id: 'UI-r1', title: '대기 행', lane: 'queue', draggable: true },
      { actions: html`<span class="worker-mini__rowops">⛓</span>` }
    );

    const line = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__head')
    );

    expect(line.lastElementChild?.className).toBe('worker-mini__rowops');
  });

  test('appends the actions to the head of a card row', () => {
    const row = renderWithActions(
      { id: 'UI-r2', title: 'PR 대기 행', lane: 'pr_wait', draggable: true },
      { actions: html`<span class="worker-mini__rowops">⛓</span>` }
    );

    const head = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__head')
    );

    expect(head.lastElementChild?.className).toBe('worker-mini__rowops');
  });

  test('renders the same DOM whether the options object is omitted or empty', () => {
    const item = /** @type {any} */ ({
      id: 'UI-r3',
      title: '동일',
      lane: 'queue',
      draggable: true
    });

    expect(shape(miniRow(item, {}))).toBe(shape(miniRow(item)));
  });
});

describe('nowPanel (UI-5ksp §4.7)', () => {
  test('places the shelf between running tiles and PR waiting rows', () => {
    render(
      nowPanel({
        count: 2,
        running_body: html`<div class="worker-rungrid"></div>`,
        pr_wait_rows: [html`<div class="pr-row"></div>`],
        pr_wait_shelf: shelvedSectionTemplate(
          [html`<div class="shelved-row"></div>`],
          false
        )
      }),
      mount
    );

    expect(
      Array.from(
        mount.querySelectorAll('#worker-now > *'),
        (el) => el.className
      )
    ).toEqual(['worker-now__hd', 'worker-rungrid', 'worker-shelved', 'pr-row']);
  });

  test('renders nothing when nothing is running or waiting', () => {
    render(nowPanel({ count: 0 }), mount);

    expect(mount.querySelector('.worker-now')).toBeNull();
  });

  test('draws the running body and the PR 대기 rows together', () => {
    render(
      nowPanel({
        count: 3,
        running_body: html`<div class="worker-rungrid"></div>`,
        pr_wait_rows: [html`<div class="pr-row"></div>`]
      }),
      mount
    );

    const now = /** @type {HTMLElement} */ (mount.querySelector('#worker-now'));

    expect(now.querySelector('.worker-rungrid')).not.toBeNull();
    expect(now.querySelector('.pr-row')).not.toBeNull();
    expect(now.querySelector('.worker-now__count')?.textContent).toBe('3');
  });

  test('marks the panel live when work is actually running', () => {
    render(nowPanel({ count: 1, live: true }), mount);

    expect(
      mount
        .querySelector('.worker-now')
        ?.classList.contains('worker-pane--live')
    ).toBe(true);
  });

  test('stays up for the 보관 bundle alone without counting it', () => {
    render(
      nowPanel({
        count: 0,
        pr_wait_shelf: shelvedSectionTemplate(
          [html`<div class="pr-row"></div>`],
          false
        )
      }),
      mount
    );

    const now = /** @type {HTMLElement} */ (mount.querySelector('#worker-now'));

    expect(now.querySelector('.worker-shelved .pr-row')).not.toBeNull();
    expect(now.querySelector('.worker-now__count')?.textContent).toBe('0');
  });
});

describe('shelvedSectionTemplate (UI-sd12 §3.4)', () => {
  test('draws no bundle without shelved rows', () => {
    expect(shelvedSectionTemplate([], true)).toBeUndefined();
  });

  test('draws a collapsed 보관 N bundle by default', () => {
    render(
      shelvedSectionTemplate(
        [html`<div class="pr-row"></div>`, html`<div class="pr-row"></div>`],
        false
      ),
      mount
    );

    const bundle = /** @type {HTMLDetailsElement} */ (
      mount.querySelector('details.worker-shelved')
    );
    expect(bundle.open).toBe(false);
    expect(
      bundle.querySelector('.worker-shelved__summary')?.textContent?.trim()
    ).toBe('보관 2');
  });
});

describe('shelveReplyToast (UI-sd12 §3.4)', () => {
  test('names the unshelve and what it re-enables', () => {
    expect(shelveReplyToast({ applied: true }, 'UI-1', false)).toEqual({
      text: 'UI-1 보관 해제 — 자동 머지가 켜져 있으면 다시 머지 대상이 됩니다',
      type: 'info'
    });
  });

  test('says nothing when the row already had the requested value', () => {
    expect(
      shelveReplyToast({ applied: false, conflict: false }, 'UI-1', true)
    ).toBeNull();
  });

  test('points a refused unshelve of a deferred bead at 되살리기 (UI-0d9i §3.3)', () => {
    const toast = shelveReplyToast(
      { applied: false, conflict: false, reason: 'deferred' },
      'UI-1',
      false
    );

    expect(toast).toEqual({
      text: 'UI-1는 보류 중이라 보관을 풀 수 없습니다 — 「보류 N」에서 되살리면 함께 풀립니다',
      type: 'error'
    });
  });

  test('names the unshelve when a running merge refuses it (UI-0d9i §3.3)', () => {
    const toast = shelveReplyToast(
      { applied: false, conflict: false, reason: 'merge_active' },
      'UI-1',
      false
    );

    expect(toast?.text).toBe(
      '머지 큐가 이 PR을 처리 중이라 지금은 보관을 풀 수 없습니다 — 처리가 끝나거나 차례를 넘긴 뒤 다시 누르세요'
    );
  });
});

describe('복잡 chip on the worker lane surfaces (UI-7nhi §3)', () => {
  const REASON = 'hard_diagnosis+invariant_reasoning';
  const COMPLEX_TITLE =
    '복잡한 작업으로 판정됨\n사유: 원인이 불명확하거나 재현이 불안정해 가설-검증 루프가 필요하다 · 정합성이 상태기계·동시성·불변식 추론에 달려 있다';

  test('draws the chip on a waiting row with the shared tooltip', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      complex_reason: REASON
    });

    const chip = /** @type {HTMLElement} */ (
      row.querySelector('.worker-card__complex')
    );

    expect(chip.textContent?.trim()).toBe('복잡');
    expect(chip.title).toBe(COMPLEX_TITLE);
  });

  test('draws the chip on a candidate card with the same tooltip', () => {
    const card = renderCandidate({ complex_reason: REASON });

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__complex')
    );

    expect(chip.textContent?.trim()).toBe('복잡');
    expect(chip.title).toBe(COMPLEX_TITLE);
  });

  test('leaves no state attribute on the chip', () => {
    const card = renderCandidate({ complex_reason: REASON });

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__complex')
    );

    expect(chip.dataset.state).toBeUndefined();
  });

  test('omits the chip when the bead carries no 복잡 판정', () => {
    const row = renderRow({ lane: 'queue', done: false });
    const card = renderCandidate({});

    expect(row.querySelector('.worker-card__complex')).toBeNull();
    expect(card.querySelector('.worker-card__complex')).toBeNull();
  });

  test('omits the chip when the reason string is empty', () => {
    const card = renderCandidate({ complex_reason: '' });

    expect(card.querySelector('.worker-card__complex')).toBeNull();
  });

  test('draws no chip line for a row whose only chip is the 복잡 판정 (UI-refs §3.2)', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      complex_reason: REASON
    });

    expect(row.querySelector('.worker-chips')).toBeNull();
    expect(
      row.querySelector('.worker-mini__head .worker-card__complex')
    ).not.toBeNull();
  });

  test('turns the chip into a 판정 button that opens a 사유 popup', () => {
    const card = renderCandidate({ complex_reason: REASON });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__complex')
    );

    expect(chip.tagName).toBe('BUTTON');
    expect(chip.classList.contains('judgement-chip')).toBe(true);
    expect(chip.dataset.chipKey).toBe('complex');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
  });

  test('keeps the 세션 권장 chip beside it on the same candidate', () => {
    const card = renderCandidate({
      complex_reason: REASON,
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip'
    });

    expect(
      card.querySelector('.worker-card__session-preferred')
    ).not.toBeNull();
    expect(card.querySelector('.worker-card__complex')).not.toBeNull();
  });
});

describe('판정 칩과 사유 팝업 (UI-8x90 §4.5)', () => {
  const REASON = 'verification_by_judgment';

  const QFR = /** @type {any} */ ({
    route: 'quick_fix',
    quick_fix_review: { state: 'stale', missing: ['테스트'], digest: null }
  });

  test('makes the worker-ineligible chip a judgement button', () => {
    const card = renderCandidate({ worker_ineligible: true });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__ineligible')
    );

    expect(chip.tagName).toBe('BUTTON');
    expect(chip.dataset.chipKey).toBe('ineligible');
  });

  test('makes the 세션 권장 chip a toggle button without a popup key', () => {
    const card = renderCandidate({
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip'
    });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__session-preferred')
    );

    expect(chip.tagName).toBe('BUTTON');
    expect(chip.dataset.chipKey).toBeUndefined();
    expect(chip.dataset.beadId).toBe('UI-qf');
  });

  test('makes the 리뷰 chip a judgement button', () => {
    const card = renderCandidate({ workflow: QFR });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__qfr')
    );

    expect(chip.tagName).toBe('BUTTON');
    expect(chip.dataset.chipKey).toBe('qfr');
  });

  test('keeps the tooltip on a judgement chip', () => {
    const card = renderCandidate({
      session_preferred: true,
      session_preferred_reason: 'user_feedback_loop'
    });

    expect(
      card
        .querySelector('.worker-card__session-preferred')
        ?.getAttribute('title')
    ).toBe(
      '진행 중 사용자 피드백 없이는 품질이 낮음 — 문안·설계 세부·방향 선택\n누르면 세션 레인 ↔ Worker 전환'
    );
  });

  test('draws the popup under the identity line of a candidate card', () => {
    const card = renderCandidate({
      complex_reason: REASON,
      chip_popover: {
        chip_key: 'complex',
        content: { title: '복잡한 작업으로 판정됨', lines: ['한 줄'] }
      }
    });
    const popover = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__head .chip-popover')
    );

    expect(popover.getAttribute('role')).toBe('dialog');
    expect(
      card.querySelector('.worker-card__complex')?.getAttribute('aria-expanded')
    ).toBe('true');
  });

  test('draws the popup under the identity line of a waiting row (UI-refs §3.2)', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      complex_reason: REASON,
      chip_popover: {
        chip_key: 'complex',
        content: { title: '복잡한 작업으로 판정됨', lines: ['한 줄'] }
      }
    });

    expect(
      row.querySelectorAll('.worker-mini__head > .chip-popover')
    ).toHaveLength(1);
    expect(row.querySelector('.worker-chips .chip-popover')).toBeNull();
  });

  test('draws the popup under the identity line of a three-line done row (UI-refs §3.2)', () => {
    const row = renderRow({
      done_layout: 'three_line',
      workflow: QFR,
      chip_popover: {
        chip_key: 'qfr',
        content: { title: '리뷰', lines: ['한 줄'] }
      }
    });

    expect(
      row.querySelectorAll('.worker-mini__row1 > .chip-popover')
    ).toHaveLength(1);
  });

  test('keeps the receipt popup in the execution line of a waiting row', () => {
    const row = renderRow({
      lane: 'queue',
      done: false,
      complex_reason: REASON,
      receipt_badge: { codes: ['absent'] },
      chip_popover: {
        chip_key: 'receipt',
        content: { title: '영수증', lines: ['한 줄'] }
      }
    });

    expect(
      row.querySelectorAll('.worker-chips--run > .chip-popover')
    ).toHaveLength(1);
  });
});

describe('judgementPopoverContent (UI-8x90 §4.5)', () => {
  test('names the 복잡 사유 sentences without a state line', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-a',
        complex_reason: 'verification_by_judgment'
      }),
      'complex'
    );

    expect(content).toEqual({
      title: '복잡한 작업으로 판정됨',
      lines: [
        '테스트가 못 잡고 리뷰어의 추론으로만 검증할 수 있다',
        '칩에 프리셋을 매려면 모니터 탭 ⚙ → 칩'
      ]
    });
  });

  test('names the 세션 권장 reason in one line', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-a',
        session_preferred: true,
        session_preferred_reason: 'external_roundtrip'
      }),
      'session_preferred'
    );

    expect(content).toEqual({
      title: '워커로 돌릴 수 있지만 세션이 낫다',
      lines: [
        '하네스 밖 상대와 예측 불가 왕복 반복 — 다른 rig 세션·사람·외부 시스템'
      ]
    });
  });

  test('says where the worker-ineligible label is removed', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({ id: 'UI-a', worker_ineligible: true }),
      'ineligible'
    );

    expect(content).toEqual({
      title: '세션 레인으로 실행된다',
      lines: [
        '워커 대신 세션 레인으로 실행된다 — 대기열에 올리면 구현 승인',
        'worker-ineligible 라벨이 붙어 있다 — 라벨은 이슈 상세의 라벨 절에서 뗀다'
      ]
    });
  });

  test('lists the missing review items', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-a',
        workflow: {
          quick_fix_review: { state: 'stale', missing: ['테스트', '문서'] }
        }
      }),
      'qfr'
    );

    expect(content).toEqual({
      title: 'quick_fix self-review 영수증이 지금 본문과 다릅니다',
      lines: ['테스트', '문서']
    });
  });

  test('says so when no review item is missing', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-a',
        workflow: { quick_fix_review: { state: 'reviewed', missing: [] } }
      }),
      'qfr'
    );

    expect(content?.lines).toEqual(['빠진 항목 없음']);
  });

  test('names the blockers the spec is waiting on', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-a',
        spec_after_blocker: true,
        blocked_by: ['UI-b', 'UI-c']
      }),
      'spec_after_blocker'
    );

    expect(content).toEqual({
      title: '선행 결과가 설계 전제 — 스펙도 선행 뒤에',
      lines: [
        '선행: UI-b · UI-c',
        '선행이 닫히면 이 표시는 저절로 사라진다 — 라벨은 이슈 상세의 라벨 절에서 뗀다'
      ]
    });
  });

  test('answers null when the 스펙 대기 judgement is absent', () => {
    expect(
      judgementPopoverContent(
        /** @type {any} */ ({ id: 'UI-a', blocked_by: ['UI-b'] }),
        'spec_after_blocker'
      )
    ).toBeNull();
  });

  test('answers null when the chip has no material', () => {
    expect(
      judgementPopoverContent(/** @type {any} */ ({ id: 'UI-a' }), 'complex')
    ).toBeNull();
  });

  test('names one sentence per receipt badge code', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-a',
        receipt_badge: { codes: ['absent'] }
      }),
      'receipt'
    );

    expect(content).toEqual({
      title: '실행 영수증 회계 잔여 — 머지는 진행',
      lines: [
        '실행 영수증이 기록되지 않았다 — 과거 Bead·외부 경로 PR은 원래 없다',
        '자동 머지 판정에는 영향이 없다 — 정정은 bd update --set-metadata exec_receipt=… 로'
      ]
    });
  });

  test('answers null when the receipt chip has no material', () => {
    expect(
      judgementPopoverContent(/** @type {any} */ ({ id: 'UI-a' }), 'receipt')
    ).toBeNull();
  });
});

describe('JUDGEMENT_CHIP_KEYS (UI-h6t1 §4.3)', () => {
  test('carries the receipt chip key', () => {
    expect(JUDGEMENT_CHIP_KEYS).toContain('receipt');
  });

  test('carries the withdrawn chip key (stall-reconcile D8)', () => {
    expect(JUDGEMENT_CHIP_KEYS).toContain('withdrawn');
  });
});

// `⏏ 내려옴` 칩 (2026-10-01 stall-reconcile D8): 후보 카드와 대기 행의 슬롯 1
// 정체성에 서고, 클릭은 판정 칩 팝업이다.
describe('내려옴 칩 (stall-reconcile D8)', () => {
  const WITHDRAWN_AT = new Date(2026, 9, 1, 9, 1).getTime();
  const MARK = {
    at: WITHDRAWN_AT,
    from_status: 'running',
    from_cause: null,
    worktree_path: '/repo/.worktrees/UI-w1',
    branch: 'UI-w1',
    has_session: true
  };

  /**
   * @param {Element} scope
   * @returns {HTMLElement|null}
   */
  function withdrawnChip(scope) {
    return scope.querySelector('[data-chip-key="withdrawn"]');
  }

  test('draws the chip in the candidate card identity line', () => {
    const card = renderCandidate({ id: 'UI-w1', withdrawn: MARK });

    expect(
      card
        .querySelector('.worker-card__head [data-chip-key="withdrawn"]')
        ?.textContent?.trim()
    ).toBe('⏏ 내려옴');
  });

  test('stands right after the priority badge', () => {
    const card = renderCandidate({
      id: 'UI-w1',
      priority: 1,
      withdrawn: MARK
    });

    expect(
      withdrawnChip(card)?.previousElementSibling?.textContent?.trim()
    ).toBe('P1');
  });

  test('makes the chip a judgement button with the shared chip part', () => {
    const card = renderCandidate({ id: 'UI-w1', withdrawn: MARK });

    const chip = /** @type {HTMLElement} */ (withdrawnChip(card));
    expect([
      chip.tagName,
      chip.classList.contains('ctl-chip'),
      chip.classList.contains('judgement-chip'),
      chip.getAttribute('aria-expanded')
    ]).toEqual(['BUTTON', true, true, 'false']);
  });

  test('draws the chip in a waiting row identity line', () => {
    const row = renderRow({
      id: 'UI-w1',
      lane: 'queue',
      done: false,
      withdrawn: MARK
    });

    expect(
      row
        .querySelector('.worker-mini__head [data-chip-key="withdrawn"]')
        ?.textContent?.trim()
    ).toBe('⏏ 내려옴');
  });

  test('opens the waiting row popup under the identity line', () => {
    const row = renderRow({
      id: 'UI-w1',
      lane: 'queue',
      done: false,
      withdrawn: MARK,
      chip_popover: {
        chip_key: 'withdrawn',
        content: { title: 'Worker에서 내린 작업', lines: ['내린 시각'] }
      }
    });

    expect(
      row.querySelector('.worker-mini__head .chip-popover')
    ).not.toBeNull();
  });

  test('opens the candidate popup under the identity line', () => {
    const card = renderCandidate({
      id: 'UI-w1',
      withdrawn: MARK,
      chip_popover: {
        chip_key: 'withdrawn',
        content: { title: 'Worker에서 내린 작업', lines: ['내린 시각'] }
      }
    });

    expect(
      card.querySelector('.worker-card__head .chip-popover')
    ).not.toBeNull();
  });

  test('draws no chip without the withdrawn material', () => {
    const card = renderCandidate({ id: 'UI-w1' });

    expect(withdrawnChip(card)).toBeNull();
  });

  test('lists when, from what state, the kept worktree and the way back', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({ id: 'UI-w1', withdrawn: MARK }),
      'withdrawn'
    );

    expect(content).toEqual({
      title: 'Worker에서 내린 작업 — 작업은 보존됨',
      lines: [
        `내린 시각 ${formatClockLocal(WITHDRAWN_AT)}`,
        '그때 상태 실행 중',
        '보존된 워크트리 /repo/.worktrees/UI-w1',
        '브랜치 UI-w1',
        '다시 대기에 넣으면 같은 세션으로 이어간다'
      ]
    });
  });

  test('names a provider pause and the cause of a failure', () => {
    const provider = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-w1',
        withdrawn: {
          ...MARK,
          from_status: 'paused',
          from_cause: 'provider_outage:usage_limit'
        }
      }),
      'withdrawn'
    );
    const failed = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-w1',
        withdrawn: { ...MARK, from_status: 'failed', from_cause: 'env:git' }
      }),
      'withdrawn'
    );

    expect([provider?.lines[1], failed?.lines[1]]).toEqual([
      '그때 상태 공급자 보류',
      '그때 상태 실패 · env:git'
    ]);
  });

  test('claims no worktree the server no longer finds', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-w1',
        withdrawn: { ...MARK, worktree_path: null, has_session: false }
      }),
      'withdrawn'
    );

    expect(content?.lines).toEqual([
      `내린 시각 ${formatClockLocal(WITHDRAWN_AT)}`,
      '그때 상태 실행 중',
      '다시 대기에 넣으면 이어간다'
    ]);
  });

  test('opens no popup when the time and state are both missing', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-w1',
        withdrawn: {
          at: null,
          from_status: null,
          from_cause: null,
          worktree_path: null,
          branch: null,
          has_session: false
        }
      }),
      'withdrawn'
    );

    expect(content).toBeNull();
  });
});

describe('영수증 회계 잔여 칩 (UI-h6t1 §4.3)', () => {
  /**
   * @param {string[]|undefined} codes
   * @returns {HTMLElement|null}
   */
  function renderReceiptRow(codes) {
    render(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-a',
          title: 'PR 대기',
          lane: 'pr_wait',
          draggable: false,
          ...(codes ? { receipt_badge: { codes } } : {})
        })
      ),
      mount
    );
    return mount.querySelector('[data-chip-key="receipt"]');
  }

  test('draws the chip on the 슬롯 5 chip line', () => {
    renderReceiptRow(['absent']);

    expect(
      mount.querySelector('.worker-chips [data-chip-key="receipt"]')
    ).not.toBeNull();
  });

  test('stands right after the 복잡 chip slot and before usage', () => {
    renderReceiptRow(['absent']);

    const chip = /** @type {HTMLElement} */ (
      mount.querySelector('[data-chip-key="receipt"]')
    );
    expect(chip.classList.contains('worker-card__receipt')).toBe(true);
    expect(chip.classList.contains('ctl-chip--label')).toBe(true);
  });

  test('keeps every code in the chip tooltip', () => {
    renderReceiptRow(['absent', 'effort_unknown']);

    expect(
      mount.querySelector('[data-chip-key="receipt"]')?.getAttribute('title')
    ).toBe('absent, effort_unknown');
  });

  test('draws no chip without codes', () => {
    expect(renderReceiptRow(undefined)).toBeNull();
  });

  test('draws no chip for an empty code list', () => {
    expect(renderReceiptRow([])).toBeNull();
  });
});

const PLAN_GROUP = {
  plan_path: 'docs/superpowers/plans/2026-09-29-plan-landing.md',
  slug: 'plan-landing',
  index: 2,
  total: 3,
  members: [
    { id: 'UI-p1', anchor: 'Phase 1', status: 'closed', blocked_by: [] },
    {
      id: 'UI-p2',
      anchor: 'Phase 2-3',
      status: 'open',
      blocked_by: ['UI-p1']
    },
    { id: 'UI-p3', anchor: 'Phase 4', status: 'open', blocked_by: ['UI-p2'] }
  ]
};

/** @type {import('./plan-place.js').PlanPlaceContext} */
const PLAN_CONTEXT = {
  root_dir: '/repo/a',
  lanes: [
    { id: 's1', label: '직렬 1', ids: ['UI-x9'] },
    { id: 's2', label: '직렬 2', ids: ['UI-p1'] }
  ],
  skipped: []
};

describe('plan 묶음 칩 (UI-ruwu §2)', () => {
  /**
   * @param {Element} scope
   * @returns {HTMLElement|null}
   */
  function planChip(scope) {
    return scope.querySelector('.worker-chips--coords [data-chip-key="plan"]');
  }

  test('draws the 5a chip text on a candidate card', () => {
    const card = renderCandidate({ id: 'UI-p2', plan_group: PLAN_GROUP });

    expect(planChip(card)?.textContent?.trim()).toBe('plan plan-landing 2/3');
  });

  test('draws the 5a chip on a waiting row', () => {
    const row = renderRow({
      id: 'UI-p2',
      lane: 'queue',
      done: false,
      plan_group: PLAN_GROUP
    });

    expect(planChip(row)?.textContent?.trim()).toBe('plan plan-landing 2/3');
  });

  test('draws the 5a chip on a PR 대기 row', () => {
    const row = renderRow({
      id: 'UI-p2',
      lane: 'pr_wait',
      done: false,
      plan_group: PLAN_GROUP
    });

    expect(planChip(row)?.textContent?.trim()).toBe('plan plan-landing 2/3');
  });

  test('draws the 5a chip on the two-line done row', () => {
    const row = renderRow({ id: 'UI-p2', plan_group: PLAN_GROUP });

    expect(
      row.querySelector('.worker-mini__row3 [data-chip-key="plan"]')
        ?.textContent
    ).toContain('plan plan-landing 2/3');
  });

  test('draws the 5a chip on the three-line done row', () => {
    const row = renderRow({
      id: 'UI-p2',
      done_layout: 'three_line',
      plan_group: PLAN_GROUP
    });

    expect(
      row.querySelector('.worker-mini__row3 [data-chip-key="plan"]')
        ?.textContent
    ).toContain('plan plan-landing 2/3');
  });

  test('draws the 5a chip on a deferred candidate card', () => {
    render(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-p2',
          title: 'deferred',
          lane: 'candidate',
          draggable: false,
          plan_group: PLAN_GROUP
        }),
        null,
        { variant: 'deferred' }
      ),
      mount
    );

    expect(planChip(mount)).not.toBeNull();
  });

  test('stands before the route chip on the coordinate line', () => {
    const row = renderRow({
      id: 'UI-p2',
      lane: 'queue',
      done: false,
      plan_group: PLAN_GROUP,
      workflow: /** @type {any} */ ({
        route: 'spec_backed',
        chips: { route: 'spec_backed', route_source: 'explicit' }
      })
    });
    const coords = /** @type {HTMLElement} */ (
      row.querySelector('.worker-chips--coords')
    );

    expect(
      Array.from(coords.children, (chip) =>
        chip.classList.contains('worker-card__plan')
          ? 'plan'
          : chip.classList.contains('ctl-chip--route')
            ? 'route'
            : 'other'
      )
    ).toEqual(['plan', 'route']);
  });

  test('makes the chip a judgement button keyed plan', () => {
    const card = renderCandidate({ id: 'UI-p2', plan_group: PLAN_GROUP });
    const chip = /** @type {HTMLElement} */ (planChip(card));

    expect([
      chip.tagName,
      chip.classList.contains('judgement-chip'),
      chip.dataset.chipKey,
      chip.getAttribute('aria-expanded')
    ]).toEqual(['BUTTON', true, 'plan', 'false']);
  });

  test.each([
    ['a candidate card', () => renderCandidate({ id: 'UI-p2' })],
    [
      'a waiting row',
      () => renderRow({ id: 'UI-p2', lane: 'queue', done: false })
    ],
    ['a done row', () => renderRow({ id: 'UI-p2' })],
    [
      'a three-line done row',
      () => renderRow({ id: 'UI-p2', done_layout: 'three_line' })
    ]
  ])('draws no chip on %s without a plan group', (_name, draw) => {
    const scope = draw();

    expect(scope.querySelector('[data-chip-key="plan"]')).toBeNull();
  });

  test('draws no chip for a malformed plan group', () => {
    const card = renderCandidate({
      id: 'UI-p2',
      plan_group: /** @type {any} */ ({ slug: 'plan-landing' })
    });

    expect(card.querySelector('[data-chip-key="plan"]')).toBeNull();
  });

  test.each([
    ['candidate card', () => renderCandidate(POPUP_ITEM)],
    [
      'waiting row',
      () => renderRow({ ...POPUP_ITEM, lane: 'queue', done: false })
    ],
    ['done row', () => renderRow(POPUP_ITEM)],
    [
      'three-line done row',
      () => renderRow({ ...POPUP_ITEM, done_layout: 'three_line' })
    ]
  ])('opens the popup under the coordinate line of a %s', (_name, draw) => {
    const scope = draw();

    expect(
      scope.querySelector('.worker-chips--coords .chip-popover')
    ).not.toBeNull();
    expect(
      scope
        .querySelector('[data-chip-key="plan"]')
        ?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(scope.querySelectorAll('.chip-popover')).toHaveLength(1);
  });
});

const POPUP_ITEM = {
  id: 'UI-p2',
  plan_group: PLAN_GROUP,
  chip_popover: {
    chip_key: 'plan',
    content: { title: 'plan plan-landing', lines: ['한 줄'] }
  }
};

describe('plan 묶음 팝업 내용 (UI-ruwu §2·§3)', () => {
  /**
   * @param {Record<string, any>} [patch]
   * @param {import('./lanes.js').PlanContextOf} [context]
   * @returns {HTMLElement}
   */
  function renderPopup(patch = {}, context = undefined) {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-p2',
        root_dir: '/repo/a',
        plan_group: PLAN_GROUP,
        ...patch
      }),
      'plan',
      context
    );
    render(chipPopoverTemplate(/** @type {any} */ (content)), mount);
    return /** @type {HTMLElement} */ (mount.querySelector('.chip-popover'));
  }

  test('titles the popup with the plan slug', () => {
    const popup = renderPopup();

    expect(popup.querySelector('.chip-popover__title')?.textContent).toBe(
      'plan plan-landing'
    );
  });

  test('lists one line per member in order', () => {
    const popup = renderPopup();

    expect(
      Array.from(popup.querySelectorAll('li .worker-dep__open'), (el) =>
        el.textContent?.trim()
      )
    ).toEqual(['UI-p1', 'UI-p2', 'UI-p3']);
  });

  test('writes anchor and status on each member line', () => {
    const popup = renderPopup();
    const lines = Array.from(popup.querySelectorAll('li'), (li) =>
      (li.textContent || '').replace(/\s+/g, ' ').trim()
    );

    expect(lines[0]).toBe('UI-p1 Phase 1 · closed');
    expect(lines[1]).toBe('UI-p2 Phase 2-3 · open ⛓ UI-p1');
  });

  test('emphasizes only the line of the current issue', () => {
    const popup = renderPopup();

    const current = Array.from(
      popup.querySelectorAll('li.chip-popover__line--current'),
      (li) => li.querySelector('.worker-dep__open')?.textContent?.trim()
    );

    expect(current).toEqual(['UI-p2']);
  });

  test('opens a member issue from its id button', () => {
    const popup = renderPopup();
    const open = /** @type {HTMLElement} */ (
      popup.querySelectorAll('.worker-dep__open')[2]
    );

    expect([open.dataset.depId, open.dataset.rootDir]).toEqual([
      'UI-p3',
      '/repo/a'
    ]);
  });

  test('writes a ⛓ mark for each open blocker', () => {
    const popup = renderPopup();

    expect(
      Array.from(
        popup.querySelectorAll('.chip-popover__member-blocker'),
        (el) => el.textContent?.trim()
      )
    ).toEqual(['⛓ UI-p1', '⛓ UI-p2']);
  });

  test('marks a blocker the last placement skipped as 세션 필요', () => {
    const popup = renderPopup({}, () => ({
      ...PLAN_CONTEXT,
      skipped: [{ id: 'UI-p1', reason: 'worker-ineligible' }]
    }));

    expect(
      popup.querySelector('.chip-popover__member-blocker')?.textContent?.trim()
    ).toBe('⛓ UI-p1 · 세션 필요');
  });

  test('draws no exit line without a surface context', () => {
    const popup = renderPopup();

    expect(popup.querySelector('.chip-popover__exit')).toBeNull();
  });

  test('draws no exit line when no serial lane exists', () => {
    const popup = renderPopup({}, () => ({ ...PLAN_CONTEXT, lanes: [] }));

    expect(popup.querySelector('.chip-popover__exit')).toBeNull();
  });

  test('draws no exit line without a repository', () => {
    const popup = renderPopup({ root_dir: '' }, () => ({
      ...PLAN_CONTEXT,
      root_dir: ''
    }));

    expect(popup.querySelector('.chip-popover__exit')).toBeNull();
  });

  test('puts the exit line last with the placement button', () => {
    const popup = renderPopup({}, () => PLAN_CONTEXT);
    const button = /** @type {HTMLButtonElement} */ (
      popup.querySelector('.chip-popover__exit [data-action="plan-place"]')
    );

    expect(
      popup.lastElementChild?.classList.contains('chip-popover__exit')
    ).toBe(true);
    expect(button.textContent?.trim()).toBe('plan 전체를 레인에 배치');
    expect([button.dataset.planPath, button.dataset.rootDir]).toEqual([
      PLAN_GROUP.plan_path,
      '/repo/a'
    ]);
  });

  test('offers serial lanes only', () => {
    const popup = renderPopup({}, () => PLAN_CONTEXT);

    expect(
      Array.from(popup.querySelectorAll('[data-plan-lane] option'), (el) =>
        el.getAttribute('value')
      )
    ).toEqual(['s1', 's2']);
  });

  test('preselects the lane where the first member already waits', () => {
    const popup = renderPopup({}, () => PLAN_CONTEXT);

    expect(
      /** @type {HTMLSelectElement} */ (popup.querySelector('[data-plan-lane]'))
        .value
    ).toBe('s2');
  });

  test('preselects the first serial lane when the first member waits nowhere', () => {
    const popup = renderPopup({}, () => ({
      ...PLAN_CONTEXT,
      lanes: [
        { id: 's1', label: '직렬 1', ids: [] },
        { id: 's2', label: '직렬 2', ids: ['UI-other'] }
      ]
    }));

    expect(
      /** @type {HTMLSelectElement} */ (popup.querySelector('[data-plan-lane]'))
        .value
    ).toBe('s1');
  });

  test('answers null without a plan group', () => {
    expect(
      judgementPopoverContent(/** @type {any} */ ({ id: 'UI-p2' }), 'plan')
    ).toBeNull();
  });

  test('carries the plan key among the judgement chip keys', () => {
    expect(JUDGEMENT_CHIP_KEYS).toContain('plan');
  });
});

describe('스펙 대기 칩 (UI-svh6 §4.3)', () => {
  test('draws the chip right after the ⛓ chip on the dependency line', () => {
    const card = renderCandidate({
      spec_after_blocker: true,
      blocked_by: ['UI-b'],
      dependency_chips: /** @type {any} */ ({
        predecessors: [{ id: 'UI-b', label: '⛓ UI-b' }],
        dependents: [{ id: 'UI-c', label: '→ UI-c' }]
      })
    });
    const primary = /** @type {HTMLElement} */ (
      card.querySelector('.worker-deps--primary')
    );

    expect(
      Array.from(primary.children, (child) => child.textContent?.trim())
    ).toEqual(['⛓ UI-b', '스펙 대기', '→ UI-c']);
  });

  test('turns the chip into a 판정 button that opens a 사유 popup', () => {
    const card = renderCandidate({
      spec_after_blocker: true,
      blocked_by: ['UI-b'],
      dependency_chips: /** @type {any} */ ({
        predecessors: [{ id: 'UI-b', label: '⛓ UI-b' }]
      })
    });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__spec-after-blocker')
    );

    expect([
      chip.tagName,
      chip.classList.contains('judgement-chip'),
      chip.dataset.chipKey,
      chip.getAttribute('aria-expanded')
    ]).toEqual(['BUTTON', true, 'spec_after_blocker', 'false']);
  });

  test('keeps the 세션 권장 chip on the head line beside it', () => {
    const card = renderCandidate({
      spec_after_blocker: true,
      blocked_by: ['UI-b'],
      session_preferred: true,
      session_preferred_reason: 'external_roundtrip',
      dependency_chips: /** @type {any} */ ({
        predecessors: [{ id: 'UI-b', label: '⛓ UI-b' }]
      })
    });

    expect([
      !!card.querySelector(
        '.worker-card__head .worker-card__session-preferred'
      ),
      !!card.querySelector(
        '.worker-deps--primary .worker-card__spec-after-blocker'
      )
    ]).toEqual([true, true]);
  });

  test('omits the chip on a candidate without the judgement', () => {
    const card = renderCandidate({
      dependency_chips: /** @type {any} */ ({
        predecessors: [{ id: 'UI-b', label: '⛓ UI-b' }]
      })
    });

    expect(card.querySelector('.worker-card__spec-after-blocker')).toBeNull();
  });

  test('opens the 사유 popup on the dependency line, not the head line', () => {
    const card = renderCandidate({
      spec_after_blocker: true,
      blocked_by: ['UI-b'],
      chip_popover: /** @type {any} */ ({
        chip_key: 'spec_after_blocker',
        content: {
          title: '선행 결과가 설계 전제 — 스펙도 선행 뒤에',
          lines: []
        }
      }),
      dependency_chips: /** @type {any} */ ({
        predecessors: [{ id: 'UI-b', label: '⛓ UI-b' }]
      })
    });

    expect([
      !!card.querySelector('.worker-deps--primary .chip-popover'),
      !!card.querySelector('.worker-card__head .chip-popover')
    ]).toEqual([true, false]);
  });
});

describe('준비 필요 판정 칩과 흐림 (UI-ff10 §6)', () => {
  const BASE = {
    queue_placeable: false,
    route_ok: true,
    awaiting_user: false,
    missing_description: false,
    placement_spec: /** @type {const} */ ('published')
  };

  /** @type {Array<[string, Partial<import('./lanes.js').MiniItem>, string]>} */
  const CASES = [
    [
      '라우팅 필요',
      { route_ok: false },
      'route가 정해지지 않아 대기 큐에 넣을 수 없습니다'
    ],
    [
      '본문 필요',
      { missing_description: true, placement_spec: 'n/a' },
      'description이 없어 대기 큐에 넣을 수 없습니다'
    ],
    [
      '스펙 충돌',
      { placement_spec: 'conflict' },
      'spec 경로가 충돌해 대기 큐에 넣을 수 없습니다'
    ],
    [
      '스펙 미발행',
      { placement_spec: 'draft' },
      'spec이 발행되지 않아 대기 큐에 넣을 수 없습니다'
    ]
  ];

  test.each(CASES)(
    'draws one %s chip with the placement title',
    (label, over, title) => {
      const card = renderCandidate({ ...BASE, ...over });
      const chips = card.querySelectorAll('.worker-card__readiness');

      expect(chips).toHaveLength(1);
      expect(chips[0].textContent?.trim()).toBe(label);
      expect(chips[0].getAttribute('title')).toBe(title);
    }
  );

  test('uses the first matching readiness reason', () => {
    const card = renderCandidate({
      ...BASE,
      route_ok: false,
      worker_ineligible: true,
      awaiting_user: true,
      missing_description: true,
      placement_spec: 'conflict'
    });

    expect(card.querySelectorAll('.worker-card__readiness')).toHaveLength(1);
    expect(
      card.querySelector('.worker-card__readiness')?.textContent?.trim()
    ).toBe('라우팅 필요');
  });

  test.each([
    ['worker-ineligible', { worker_ineligible: true }],
    ['awaiting-user', { awaiting_user: true }]
  ])('omits a new chip for %s', (_name, over) => {
    const card = renderCandidate({ ...BASE, ...over });

    expect(card.querySelector('.worker-card__readiness')).toBeNull();
  });

  test('keeps 스펙 대기 before the readiness chip in slot 4a', () => {
    const card = renderCandidate({
      ...BASE,
      placement_spec: 'draft',
      spec_after_blocker: true,
      blocked_by: ['UI-b']
    });
    const primary = /** @type {HTMLElement} */ (
      card.querySelector('.worker-deps--primary')
    );

    expect(
      Array.from(primary.children, (child) => child.textContent?.trim())
    ).toEqual(['스펙 대기', '스펙 미발행']);
  });

  test('opens the readiness reason popup under slot 4a', () => {
    const item = /** @type {any} */ ({
      ...BASE,
      id: 'UI-qf',
      placement_spec: 'conflict'
    });
    const chip_popover = judgementPopoverOf(
      item,
      (/** @type {string} */ chip_key) => chip_key === 'readiness'
    );

    const card = renderCandidate({ ...item, chip_popover });

    expect(
      card
        .querySelector('.worker-card__readiness')
        ?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(
      card.querySelector('.worker-deps--primary .chip-popover__title')
        ?.textContent
    ).toBe('spec 경로가 충돌해 대기 큐에 넣을 수 없습니다');
  });

  test('uses one dimming class when blocked and not ready overlap', () => {
    const card = renderCandidate({ ...BASE, blocked: true });

    expect(card.classList.contains('worker-card--blocked')).toBe(true);
    expect(
      Array.from(card.classList).filter(
        (name) => name === 'worker-card--blocked'
      )
    ).toHaveLength(1);
  });

  test('dims an unplaceable worker-ineligible card like any other', () => {
    const card = renderCandidate({
      ...BASE,
      queue_placeable: false,
      worker_ineligible: true
    });

    expect(card.classList.contains('worker-card--ineligible')).toBe(false);
    expect(card.classList.contains('worker-card--blocked')).toBe(true);
  });

  test('leaves a ready unblocked card undimmed', () => {
    const card = renderCandidate({ ...BASE, queue_placeable: true });

    expect(card.classList.contains('worker-card--blocked')).toBe(false);
  });
});

describe('완료 실패 로그 경로 (UI-8w4t §4)', () => {
  test('renders the log path and its copy control on slot 5', () => {
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      log_path: '/state/bdui/repo/logs/op-1.log'
    });

    expect(
      row.querySelector('.worker-chips .worker-ev__path')?.textContent
    ).toBe('/state/bdui/repo/logs/op-1.log');
    expect(
      row.querySelector('.worker-chips [data-seam="log-path-copy"]')
    ).not.toBeNull();
  });

  test('draws nothing when the failure left no log behind', () => {
    const row = renderRow({ lane: 'pr_wait', done: false });

    expect(row.querySelector('.worker-ev__path')).toBeNull();
    expect(row.querySelector('[data-seam="log-path-copy"]')).toBeNull();
  });

  test('puts the absolute path on the clipboard when the control is clicked', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const row = renderRow({
      lane: 'pr_wait',
      done: false,
      log_path: '/state/bdui/repo/logs/op-1.log'
    });

    /** @type {HTMLButtonElement} */ (
      row.querySelector('.worker-ev__copy')
    ).click();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith('/state/bdui/repo/logs/op-1.log');
    vi.unstubAllGlobals();
  });
});

describe('조작 형태 토큰 `.op-btn` (UI-6g3t §3.2·§3.3)', () => {
  test('leads the candidate foot button with its icon', () => {
    const card = renderCandidate({});

    const place = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(place.textContent?.trim()).toBe('↴ 대기로');
  });

  test('gives the candidate foot button the primary token', () => {
    const card = renderCandidate({});

    const place = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(place.classList.contains('op-btn')).toBe(true);
    expect(place.classList.contains('op-btn--primary')).toBe(true);
  });

  test('gives the lane menu cancel the icon token', () => {
    const card = renderCandidate(
      {},
      { bead_id: 'UI-qf', lanes: [{ id: 'parallel', label: '병렬', count: 3 }] }
    );

    const cancel = /** @type {HTMLElement} */ (
      card.querySelector('.worker-card__place-cancel')
    );

    expect(cancel.classList.contains('op-btn')).toBe(true);
    expect(cancel.classList.contains('op-btn--icon')).toBe(true);
  });
});

describe('queueRowOps (UI-6g3t §4)', () => {
  /**
   * @param {Partial<import('./lanes.js').MiniItem>} item
   * @param {{ nudgeable?: boolean }} [options]
   * @returns {HTMLElement|null}
   */
  function renderOps(item, options) {
    render(
      html`<div>
        ${queueRowOps(
          /** @type {any} */ ({ id: 'UI-q1', draggable: true, ...item }),
          options
        )}
      </div>`,
      mount
    );
    return mount.querySelector('.worker-mini__rowops');
  }

  test('renders only 지금 시작, ✕ and ⋯ without nudgeable', () => {
    const ops = renderOps({});

    const glyphs = Array.from(
      /** @type {HTMLElement} */ (ops).querySelectorAll('button')
    ).map((button) => button.textContent?.trim());

    expect(glyphs).toEqual(['지금 시작', '✕', '⋯']);
  });

  test('renders 지금 시작 ↑ ↓ ✕ ⋯ in that order when nudgeable', () => {
    const ops = renderOps({}, { nudgeable: true });

    const glyphs = Array.from(
      /** @type {HTMLElement} */ (ops).querySelectorAll('button')
    ).map((button) => button.textContent?.trim());

    expect(glyphs).toEqual(['지금 시작', '↑', '↓', '✕', '⋯']);
  });

  test.each([
    ['a row with every operation', {}],
    ['a row that cannot be dragged', { draggable: false }]
  ])('wraps the group inside a narrow column on %s', (_name, fields) => {
    const ops = renderOps(fields, { nudgeable: true });

    // The one class whose rule wraps a row's buttons and caps the group at the
    // card. The isolated overflow probe measures the result.
    expect(ops?.classList.contains('worker-mini__actions')).toBe(true);
  });

  test('keeps ✕ and ⋯ last so their place does not move with the width', () => {
    const ops = renderOps({}, { nudgeable: true });

    const last = Array.from(/** @type {HTMLElement} */ (ops).children).slice(
      -2
    );

    expect(last[0].className).toContain('worker-mini__rowops-remove');
    expect(last[1].className).toContain('worker-force__open');
  });

  test('carries the queue-remove action and the icon token on ✕', () => {
    const ops = renderOps({}, { nudgeable: true });

    const remove = /** @type {HTMLElement} */ (
      /** @type {HTMLElement} */ (ops).querySelector(
        '.worker-mini__rowops-remove'
      )
    );

    expect(remove.getAttribute('data-action')).toBe('queue-remove');
    expect(remove.classList.contains('op-btn')).toBe(true);
    expect(remove.classList.contains('op-btn--icon')).toBe(true);
  });

  test('names every icon-only button for assistive tech', () => {
    const ops = renderOps({}, { nudgeable: true });

    const named = Array.from(
      /** @type {HTMLElement} */ (ops).querySelectorAll('button')
    )
      .filter((button) => button.classList.contains('op-btn--icon'))
      .every(
        (button) =>
          button.title !== '' && button.getAttribute('aria-label') !== null
      );

    expect(named).toBe(true);
  });

  test.each([
    ['a departed row', { done: true }],
    ['a row that cannot be dragged', { draggable: false }]
  ])('leaves only ⋯ on %s', (_name, fields) => {
    const ops = renderOps(fields);

    expect(ops?.textContent?.trim()).toBe('⋯');
  });

  test('renders nothing for the shadow of a running tile', () => {
    const ops = renderOps({ draggable: false, ghost: true });

    expect(ops).toBeNull();
  });
});

describe('대기 진입 유예 (UI-q1tg §3.3)', () => {
  const NOW = 1_700_000_000_000;

  afterEach(() => {
    vi.restoreAllMocks();
    bindQueueGraceSource(null);
  });

  /**
   * @param {Partial<import('./lanes.js').MiniItem>} item
   * @returns {HTMLElement}
   */
  function renderWaitingRow(item) {
    render(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-g1',
          title: '대기 행',
          lane: 'queue',
          done: false,
          draggable: true,
          ...item
        }),
        {
          actions: queueRowOps(
            /** @type {any} */ ({
              id: 'UI-g1',
              draggable: true,
              ...item
            })
          )
        }
      ),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-mini'));
  }

  test('draws the grace chip in the slot 4a line', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 5_000 });

    expect(
      row.querySelector('.worker-deps--primary .worker-dep--grace')?.textContent
    ).toContain('⏳ 15초');
  });

  test('counts down the grace the timing settings name', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    bindQueueGraceSource(() => 60);

    const row = renderWaitingRow({ added_at: NOW - 5_000 });

    expect(
      row.querySelector('.worker-deps--primary .worker-dep--grace')?.textContent
    ).toContain('⏳ 55초');
  });

  test('falls back to twenty seconds when no timing value is bound', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    bindQueueGraceSource(() => null);

    const row = renderWaitingRow({ added_at: NOW - 5_000 });

    expect(
      row.querySelector('.worker-deps--primary .worker-dep--grace')?.textContent
    ).toContain('⏳ 15초');
  });

  test('draws no grace for a zero-second setting', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    bindQueueGraceSource(() => 0);

    const row = renderWaitingRow({ added_at: NOW - 1_000 });

    expect(row.querySelector('.worker-dep--grace')).toBeNull();
  });

  test('draws the start-now button in the slot 1 조작 group', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 5_000 });

    expect(
      row.querySelector('.worker-mini__head .worker-mini__rowops .op-btn')
        ?.textContent
    ).toContain('지금 시작');
  });

  test('keeps ✕ and ⋯ at the end of the 조작 group', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 5_000 });

    const glyphs = Array.from(
      row.querySelectorAll('.worker-mini__rowops button')
    ).map((button) => button.textContent?.trim());
    expect(glyphs).toEqual(['지금 시작', '✕', '⋯']);
  });

  test('keeps only the start-now button once the grace has run out (UI-jq61)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 20_000 });

    expect([
      row.querySelector('.worker-dep--grace'),
      row.querySelector('.worker-mini__start-now')?.textContent?.trim()
    ]).toEqual([null, '지금 시작']);
  });

  test('keeps only the start-now button on a row with no added_at (UI-jq61)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({});

    expect([
      row.querySelector('.worker-dep--grace'),
      row.querySelector('.worker-mini__start-now')?.textContent?.trim()
    ]).toEqual([null, '지금 시작']);
  });

  test('titles the past-grace start-now button without mentioning grace (UI-jq61)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 20_000 });

    expect(
      row.querySelector('.worker-mini__start-now')?.getAttribute('title')
    ).toBe('자동 시작을 기다리지 않고 이 항목을 지금 실행합니다');
  });

  test('keeps the grace title on a start-now button still in grace (UI-jq61)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 5_000 });

    expect(
      row.querySelector('.worker-mini__start-now')?.getAttribute('title')
    ).toBe('대기 진입 유예를 이 항목에 대해서만 걷고 지금 실행합니다');
  });

  test('sends the bead id with the start-now click target', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 1_000 });

    expect(
      row
        .querySelector('[data-action="queue-start-now"]')
        ?.getAttribute('data-bead-id')
    ).toBe('UI-g1');
  });

  test('draws the start-now button without the grace chip on a manual_only row (UI-jkn9)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 5_000, manual_only: true });

    expect([
      row.querySelector('.worker-dep--grace'),
      row.querySelector('.worker-mini__start-now')?.textContent?.trim()
    ]).toEqual([null, '지금 시작']);
  });

  test('titles a manual_only start-now button without promising an automatic start (UI-jkn9)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const titles = [NOW - 5_000, NOW - 20_000].map((added_at) =>
      renderWaitingRow({ added_at, manual_only: true })
        .querySelector('.worker-mini__start-now')
        ?.getAttribute('title')
    );

    expect(titles).toEqual([
      '자동 진행은 꺼 둔 채 이 항목만 지금 실행합니다',
      '자동 진행은 꺼 둔 채 이 항목만 지금 실행합니다'
    ]);
  });

  test('keeps the start-now button on a gated manual_only row (UI-3pu9 §4.2)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({
      manual_only: true,
      gate: /** @type {any} */ ({
        kind: 'provider_outage',
        label: '⏳ 공급자 보류',
        title: '러너 전체가 공급자 장애로 보류',
        since: NOW - 60_000,
        next_at: null,
        runner: 'codex',
        probe_ready: true,
        lines: ['출구: 다음 프로브']
      })
    });

    expect(row.querySelector('.worker-mini__start-now')).not.toBeNull();
    expect(row.querySelector('.worker-dep--grace')).toBeNull();
  });

  test('keeps both on a grace row whose repo still auto-advances (UI-3pu9 §4.2)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);

    const row = renderWaitingRow({ added_at: NOW - 5_000, manual_only: false });

    expect(row.querySelector('.worker-dep--grace')?.textContent).toContain(
      '⏳ 15초'
    );
    expect(row.querySelector('.worker-mini__start-now')).not.toBeNull();
  });
});

// 게이트 칩과 게이트 조작 (UI-01wh §3.2·§3.3). 막힌 대기 행이 정지·보류를 말하는
// 유일한 자리이므로 칩의 자리(4a 맨 앞)와 조작의 순서가 이 블록의 주제다.
describe('waiting row gate chip and operations (UI-01wh §3.2·§3.3)', () => {
  /**
   * @param {Partial<import('./lane-model.js').LaneGate>} [patch]
   * @returns {any}
   */
  function gate(patch = {}) {
    return {
      kind: 'provider_outage',
      label: '⏳ 공급자 보류',
      title: '공급자 장애',
      since: 5000,
      next_at: null,
      lines: ['공급자 장애', '출구: ↻ 지금 프로브'],
      ...patch
    };
  }

  /** The server-recorded usage gate that carries every probe material (UI-1l3a §3.3). */
  const RECORDED_USAGE_GATE = gate({
    kind: 'provider_usage',
    label: '⏳ 공급자 보류 13:00',
    title: '⏳ 공급자 보류 13:00',
    since: 4242,
    runner: 'claude',
    probe_ready: true,
    lines: [
      '⏳ 공급자 보류 13:00',
      'sonnet · 업무',
      '출구: [지금 시작](이 행만, 게이트 무시) — target은 프로브 성공 시 자동 해제'
    ]
  });

  /**
   * @param {any} item
   * @returns {HTMLElement|null}
   */
  function renderQueueRow(item) {
    render(
      miniRow(
        /** @type {any} */ ({
          id: 'UI-q1',
          title: '대기 행',
          draggable: true,
          lane: 'queue',
          ...item
        })
      ),
      mount
    );
    return mount.querySelector('.worker-mini');
  }

  /**
   * @param {any} item
   * @returns {HTMLElement|null}
   */
  function renderOps(item) {
    render(
      html`<div>
        ${queueRowOps(
          /** @type {any} */ ({ id: 'UI-q1', draggable: true, ...item })
        )}
      </div>`,
      mount
    );
    return mount.querySelector('.worker-mini__rowops');
  }

  test('puts the gate chip first on the slot-4a line', () => {
    const row = renderQueueRow({ gate: gate(), added_at: Date.now() });

    const first = /** @type {HTMLElement} */ (
      /** @type {HTMLElement} */ (row).querySelector('.worker-deps--primary')
        ?.firstElementChild
    );

    expect([first.className, first.getAttribute('data-chip-key')]).toEqual([
      'ui-chip worker-dep worker-dep--gate worker-dep--gate-provider_outage judgement-chip',
      'gate'
    ]);
  });

  test('draws no gate chip on a row that carries no gate', () => {
    const row = renderQueueRow({});

    expect(
      /** @type {HTMLElement} */ (row).querySelector('.worker-dep--gate')
    ).toBeNull();
  });

  test('draws each gate kind with its own text and colour variant', () => {
    const kinds = [
      gate({
        kind: 'provider_outage',
        label: '⏳ 공급자 보류 · 다음 프로브 12:30'
      }),
      gate({ kind: 'provider_usage', label: '⏳ 공급자 보류 13:00' })
    ].map((value) => {
      const row = renderQueueRow({ gate: value });
      const chip = /** @type {HTMLElement} */ (
        /** @type {HTMLElement} */ (row).querySelector('.worker-dep--gate')
      );
      return [
        chip.className.includes(`worker-dep--gate-${value.kind}`),
        chip.textContent?.trim()
      ];
    });

    expect(kinds).toEqual([
      [true, '⏳ 공급자 보류 · 다음 프로브 12:30'],
      [true, '⏳ 공급자 보류 13:00']
    ]);
  });

  test('reads the provider gate label from the same function as the tile badge', () => {
    const label = providerHoldBadgeText(
      /** @type {any} */ ({ kind: 'outage', next_probe_at: 1_800_000_000_000 })
    );
    const row = renderQueueRow({
      gate: gate({ kind: 'provider_outage', label })
    });

    expect(
      /** @type {HTMLElement} */ (row)
        .querySelector('.worker-dep--gate')
        ?.textContent?.trim()
    ).toBe(label);
  });

  test('orders provider row operations without a queue resume', () => {
    const ops = renderOps({ gate: gate() });

    const labels = Array.from(
      /** @type {HTMLElement} */ (ops).querySelectorAll('button')
    ).map((button) => button.textContent?.trim());

    expect(labels).toEqual(['지금 시작', '✕', '⋯']);
  });

  test('draws 지금 시작 but no ▶ 재개 on a provider gate outside the grace', () => {
    const ops = renderOps({
      gate: gate({ kind: 'provider_outage', since: null })
    });

    const labels = Array.from(
      /** @type {HTMLElement} */ (ops).querySelectorAll('button')
    ).map((button) => button.textContent?.trim());

    expect(labels).toEqual(['지금 시작', '✕', '⋯']);
  });

  // 서버 기록으로 선 게이트도 같은 `item.gate` 재료다 (UI-1l3a §3.3). `↻ 지금
  // 프로브`는 이 슬롯을 떠나 게이트 칩 팝업으로 갔다 (UI-pw2g §3.4).
  test('leaves only 지금 시작 in the slot-1 ops of a recorded provider gate', () => {
    const ops = renderOps({
      lane: 's1',
      queue_index: 0,
      gate: RECORDED_USAGE_GATE
    });

    const labels = Array.from(
      /** @type {HTMLElement} */ (ops).querySelectorAll('button')
    ).map((button) => button.textContent?.trim());

    expect(labels).toEqual(['지금 시작', '✕', '⋯']);
  });

  test('puts ↻ 지금 프로브 in the exit line of the gate chip popup', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({ id: 'UI-q1', gate: RECORDED_USAGE_GATE }),
      'gate'
    );
    render(chipPopoverTemplate(/** @type {any} */ (content)), mount);

    const exit = /** @type {HTMLElement} */ (
      mount.querySelector('.chip-popover__exit .worker-mini__provider-probe')
    );
    expect(exit.textContent?.trim()).toBe('↻ 지금 프로브');
    expect([exit.dataset.runner, exit.dataset.since]).toEqual([
      'claude',
      '4242'
    ]);
  });

  test('draws no exit line when the gate carries no probe material', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({ id: 'UI-q1', gate: gate() }),
      'gate'
    );
    render(chipPopoverTemplate(/** @type {any} */ (content)), mount);

    expect(mount.querySelector('.chip-popover__exit')).toBeNull();
  });

  test('draws start-now but no resume on an ungated row past its grace', () => {
    const ops = renderOps({ added_at: 1 });

    const labels = Array.from(
      /** @type {HTMLElement} */ (ops).querySelectorAll('button')
    ).map((button) => button.textContent?.trim());

    expect(labels).toEqual(['지금 시작', '✕', '⋯']);
  });

  test('makes the gate popup content from the gate lines', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({ id: 'UI-q1', gate: gate() }),
      'gate'
    );

    expect(content).toEqual({
      title: '자동 디스패치가 막혀 있다',
      lines: ['공급자 장애', '출구: ↻ 지금 프로브']
    });
  });
});

describe('직렬 레인 선두 조건의 [지금 시작] (직렬 레인 순서 고정 §6.2)', () => {
  const NOW = 1_700_000_000_000;

  /**
   * @param {Partial<Record<string, any>>} [patch]
   * @returns {{ id: string, added_at?: number, lane?: string, queue_index?: number, gate?: any }}
   */
  function row(patch = {}) {
    return { id: 'UI-1', lane: 's1', queue_index: 1, ...patch };
  }

  test('withholds the button from a grace-pending non-head serial row', () => {
    const template = startNowButtonTemplate(row({ added_at: NOW }), NOW);

    expect(template).toBe('');
  });

  test('withholds the button from a gated non-head serial row', () => {
    const template = startNowButtonTemplate(
      row({ gate: { kind: 'systemic', since: NOW } }),
      NOW
    );

    expect(template).toBe('');
  });

  test('withholds the button from a manual_only non-head serial row (UI-jkn9)', () => {
    const template = startNowButtonTemplate(
      row({ added_at: 1, manual_only: true }),
      NOW
    );

    expect(template).toBe('');
  });

  test('keeps the button on a manual_only serial lane head (UI-jkn9)', () => {
    render(
      startNowButtonTemplate(
        row({ queue_index: 0, added_at: 1, manual_only: true }),
        NOW
      ),
      mount
    );

    expect(mount.querySelector('.worker-mini__start-now')).not.toBeNull();
  });

  test('keeps the button on the serial lane head', () => {
    render(
      startNowButtonTemplate(row({ queue_index: 0, added_at: NOW }), NOW),
      mount
    );

    expect(mount.querySelector('.worker-mini__start-now')).not.toBeNull();
  });

  test('withholds the button from a non-head serial row past its grace', () => {
    const template = startNowButtonTemplate(row({ added_at: 1 }), NOW);

    expect(template).toBe('');
  });

  test('keeps the button on the serial lane head past its grace (UI-jq61)', () => {
    render(
      startNowButtonTemplate(row({ queue_index: 0, added_at: 1 }), NOW),
      mount
    );

    expect(mount.querySelector('.worker-mini__start-now')).not.toBeNull();
  });

  test('keeps the button on a parallel queue row past its grace (UI-jq61)', () => {
    render(
      startNowButtonTemplate(
        row({ lane: 'queue', queue_index: 3, added_at: 1 }),
        NOW
      ),
      mount
    );

    expect(mount.querySelector('.worker-mini__start-now')).not.toBeNull();
  });

  test('keeps the button on a parallel queue row', () => {
    render(
      startNowButtonTemplate(
        row({ lane: 'queue', queue_index: 3, added_at: NOW }),
        NOW
      ),
      mount
    );

    expect(mount.querySelector('.worker-mini__start-now')).not.toBeNull();
  });
});

describe('선행 대기 held 타일의 어휘 행 (직렬 레인 순서 고정 §5.4)', () => {
  test('badges a held prerequisite wait as 선행 대기', () => {
    render(
      waitStatusBadge({
        held_kind: 'waiting',
        held: { cause: 'prerequisite_unmet' }
      }),
      mount
    );

    expect(
      mount.querySelector('.worker-mini__badge')?.textContent?.trim()
    ).toBe('⛓ 선행 대기');
  });

  test('keeps the same badge when every blocker is already released', () => {
    render(
      waitStatusBadge({
        held_kind: 'waiting',
        held: /** @type {any} */ ({ cause: 'prerequisite_unmet', blockers: [] })
      }),
      mount
    );

    expect(
      mount.querySelector('.worker-mini__badge')?.textContent?.trim()
    ).toBe('⛓ 선행 대기');
  });
});

describe('대기 카드 표면 정리 2차 (UI-0bvr)', () => {
  /**
   * @param {Partial<import('./lanes.js').MiniItem>} item
   * @param {{ actions?: import('lit-html').TemplateResult, card?: boolean }} [options]
   * @returns {HTMLElement}
   */
  function renderQueueRow(item, options = {}) {
    render(
      miniRow(
        /** @type {any} */ ({
          id: 'A-1',
          title: '대기 행',
          lane: 'queue',
          draggable: true,
          root_dir: '/repo',
          ...item
        }),
        options
      ),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-mini'));
  }

  /**
   * One server prerequisite reason with an empty headline, as UI-0bvr §4.2
   * leaves it.
   *
   * @param {string} bead_id
   * @param {string[]} blockers
   * @returns {import('../../../server/worker/wait-judgment.js').WaitReason}
   */
  function prerequisiteOf(bead_id, blockers) {
    return waitReason({
      headline: '',
      subject: { bead_id, root_dir: '/repo' },
      targets: blockers.map((id) => ({ id, kind: 'issue' }))
    });
  }

  test('says 선행 대기 once on a row carrying only that reason', () => {
    const row = renderQueueRow({
      reason: '',
      wait_reasons: [prerequisiteOf('A-1', ['A-2'])]
    });

    const said = (row.textContent || '').match(/선행 대기/g) || [];

    expect(said).toHaveLength(1);
  });

  test('draws no times line on a prerequisite waiting row', () => {
    const row = renderQueueRow({
      wait_reasons: [
        { ...prerequisiteOf('A-1', ['A-2']), since: NOW - 2 * HOUR }
      ]
    });

    expect(row.querySelector('.wait-reason__times')).toBeNull();
  });

  test('carries the blocker status on the slot 4a prerequisite chip', () => {
    const row = renderQueueRow({
      dependency_chips: {
        predecessors: [{ id: 'A-2', label: '⛓ A-2', title: '⛓ A-2 — 선행' }]
      },
      wait_reasons: [
        waitReason({
          headline: '',
          targets: [{ id: 'A-2', kind: 'issue', status: 'blocked' }]
        })
      ]
    });

    expect(
      row.querySelector('.worker-dep--pred')?.getAttribute('title')
    ).toContain('· blocked');
  });

  test('assembles the summary item line from the prerequisite targets', () => {
    render(
      blockedSummaryTemplate([
        { root_dir: '/repo', wait_reasons: [prerequisiteOf('A-1', ['A-2'])] }
      ]),
      mount
    );

    expect(mount.querySelector('.wait-summary__item')?.textContent).toContain(
      '선행 A-2'
    );
  });

  test('says a stop in words in the summary item line', () => {
    render(
      blockedSummaryTemplate([
        {
          root_dir: '/repo',
          wait_reasons: [
            {
              .../** @type {any} */ (prerequisiteOf('A-1', [])),
              kind: 'recovery',
              headline: '대기 · recovery:authority',
              verdict: 'action_required'
            }
          ]
        }
      ]),
      mount
    );

    expect(mount.querySelector('.wait-summary__item')?.textContent).toContain(
      '승인 범위 밖의 허락이 필요해 멈춤'
    );
  });

  test('counts the prerequisites after the first in the item line', () => {
    render(
      blockedSummaryTemplate([
        {
          root_dir: '/repo',
          wait_reasons: [prerequisiteOf('A-1', ['A-2', 'A-3'])]
        }
      ]),
      mount
    );

    expect(mount.querySelector('.wait-summary__item')?.textContent).toContain(
      '선행 A-2 외 1'
    );
  });

  test('drops an issue whose every prerequisite is another blocked row', () => {
    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: [
          prerequisiteOf('A-1', ['A-9']),
          prerequisiteOf('A-2', ['A-1'])
        ]
      }
    ]);

    expect(summary.groups[0].entries.map((entry) => entry.id)).toEqual(['A-1']);
  });

  /**
   * A-2 waits on A-1, which is itself a blocked row, and A-2 also waits on a
   * person — the mixed-reason case of §6.2 where only the prerequisite is
   * represented upstream.
   *
   * @param {Partial<import('../../../server/worker/wait-judgment.js').WaitReason>} [prerequisite_patch]
   * @returns {Array<{ root_dir: string, wait_reasons: import('../../../server/worker/wait-judgment.js').WaitReason[] }>}
   */
  function mixedReasonWorkspaces(prerequisite_patch = {}) {
    return [
      {
        root_dir: '/repo',
        wait_reasons: [
          prerequisiteOf('A-1', ['A-9']),
          waitReason({
            headline: '',
            subject: { bead_id: 'A-2', root_dir: '/repo' },
            targets: [{ id: 'A-1', kind: 'issue' }],
            ...prerequisite_patch
          }),
          waitReason({
            kind: 'awaiting_user',
            headline: '사람 확인을 기다림',
            subject: { bead_id: 'A-2', root_dir: '/repo' },
            targets: []
          })
        ]
      }
    ];
  }

  test('counts an upstream-covered issue that still carries another reason', () => {
    const summary = blockedSummary(mixedReasonWorkspaces());

    expect(summary.count).toBe(2);
  });

  test('lists an upstream-covered issue under its remaining kind', () => {
    const summary = blockedSummary(mixedReasonWorkspaces());

    const people = summary.groups.find((group) => group.label === '확인 필요');

    expect(people?.entries.map((entry) => entry.id)).toEqual(['A-2']);
  });

  test('drops only the covered prerequisite from the 선행 group', () => {
    const summary = blockedSummary(mixedReasonWorkspaces());

    const prerequisites = summary.groups.find(
      (group) => group.label === '선행'
    );

    expect(prerequisites?.entries.map((entry) => entry.id)).toEqual(['A-1']);
  });

  test('leaves a covered action-required prerequisite out of the action count', () => {
    const summary = blockedSummary(
      mixedReasonWorkspaces({ verdict: 'action_required' })
    );

    expect(summary.action_count).toBe(0);
  });

  test('keeps a foreign prerequisite in the blocked count', () => {
    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: [
          prerequisiteOf('A-1', ['A-9']),
          waitReason({
            kind: 'prerequisite_foreign',
            headline: '',
            subject: { bead_id: 'A-2', root_dir: '/repo' },
            targets: [{ id: 'OTHER-1', kind: 'issue' }]
          })
        ]
      }
    ]);

    expect(summary.count).toBe(2);
  });

  test('counts both rows of a two-row wait cycle', () => {
    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: [
          prerequisiteOf('A-1', ['A-2']),
          prerequisiteOf('A-2', ['A-1'])
        ]
      }
    ]);

    expect(summary.count).toBe(2);
  });

  test('counts every row of a three-row wait cycle', () => {
    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: [
          prerequisiteOf('A-1', ['A-2']),
          prerequisiteOf('A-2', ['A-3']),
          prerequisiteOf('A-3', ['A-1'])
        ]
      }
    ]);

    expect(summary.count).toBe(3);
  });

  test('drops a tail row hanging off a wait cycle', () => {
    const summary = blockedSummary([
      {
        root_dir: '/repo',
        wait_reasons: [
          prerequisiteOf('A-1', ['A-2']),
          prerequisiteOf('A-2', ['A-1']),
          prerequisiteOf('A-3', ['A-1'])
        ]
      }
    ]);

    expect(summary.groups[0].entries.map((entry) => entry.id)).toEqual([
      'A-1',
      'A-2'
    ]);
  });

  test('opens the blocked summary as a top-layer dialog (UI-0bvr §8)', () => {
    render(
      blockedSummaryTemplate([
        { root_dir: '/repo', wait_reasons: [prerequisiteOf('A-1', ['A-2'])] }
      ]),
      mount
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.wait-summary > .worker-kpi__chip')
    ).click();

    expect(
      mount.querySelector('dialog.wait-summary__dialog')?.hasAttribute('open')
    ).toBe(true);
  });

  test('closes the blocked summary dialog when an item navigates', () => {
    render(
      html`${blockedSummaryTemplate([
          { root_dir: '/repo', wait_reasons: [prerequisiteOf('A-1', ['A-2'])] }
        ])}
        <div
          class="worker-mini"
          data-root-dir="/repo"
          data-bead-id="A-1"
        ></div>`,
      mount
    );
    const card = /** @type {HTMLElement} */ (
      mount.querySelector('.worker-mini')
    );
    card.scrollIntoView = vi.fn();
    /** @type {HTMLElement} */ (
      mount.querySelector('.wait-summary > .worker-kpi__chip')
    ).click();

    /** @type {HTMLElement} */ (
      mount.querySelector('.wait-summary__item')
    ).click();

    expect(
      mount.querySelector('dialog.wait-summary__dialog')?.hasAttribute('open')
    ).toBe(false);
  });

  test('gives the waiting row the card variant at every width', () => {
    const row = renderQueueRow({}, {});

    expect(row.classList.contains('worker-mini--card')).toBe(true);
  });

  test('gives the waiting row title a line of its own', () => {
    const row = renderQueueRow({}, {});

    expect(
      row.querySelector('.worker-mini__body > .worker-mini__title')
    ).not.toBeNull();
    expect(
      row.querySelector('.worker-mini__head .worker-mini__title')
    ).toBeNull();
  });

  test('keeps row operations last in the head and moves the reason below it', () => {
    const row = renderQueueRow(
      { reason: '⛔ spec_missing_at_base' },
      {
        actions: /** @type {any} */ (
          queueRowOps(/** @type {any} */ ({ id: 'A-1', draggable: true }))
        )
      }
    );
    const head = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__head')
    );

    expect(head.lastElementChild?.classList).toContain('worker-mini__rowops');
    expect(head.querySelector('.worker-mini__reason')).toBeNull();
    expect(head.nextElementSibling?.className).toBe('worker-mini__reason-line');
    expect(head.nextElementSibling?.textContent).toContain(
      '⛔ spec_missing_at_base'
    );
  });
});

describe('바인딩된 판정 칩 (UI-wg68 §5)', () => {
  const PRESET = {
    id: 'p1',
    name: '오퍼스 → 클로드',
    applies_to: 'general',
    settings: { impl_runtime: 'claude' }
  };

  /**
   * @param {Record<string, any>} item
   * @returns {HTMLElement}
   */
  function renderCard(item) {
    const host = document.createElement('div');
    render(
      candidateCard(
        /** @type {any} */ ({
          id: 'UI-b1',
          root_dir: '/repo',
          title: '바인딩',
          lane: 'candidate',
          reason: '',
          route: 'spec_backed',
          ...item
        })
      ),
      host
    );
    return host;
  }

  afterEach(() => {
    setChipPresetContext(null);
  });

  test('turns a bound 복잡 chip into an apply button', () => {
    setChipPresetContext({
      bindings: { complex: 'p1', frontend: null, backend: null },
      presets: [PRESET],
      revision: 3
    });

    const card = renderCard({
      complex_reason: 'hard_diagnosis',
      chip_metadata: {}
    });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.judgement-chip--bound')
    );

    expect(chip.dataset.chipKey).toBe('complex');
    expect(chip.dataset.state).toBe('unapplied');
    expect(chip.dataset.beadId).toBe('UI-b1');
    expect(chip.dataset.rootDir).toBe('/repo');
  });

  test('marks a chip whose preset stands as applied', () => {
    setChipPresetContext({
      bindings: { complex: 'p1', frontend: null, backend: null },
      presets: [PRESET],
      revision: 3
    });

    const card = renderCard({
      complex_reason: 'hard_diagnosis',
      chip_metadata: {
        chip_preset_source: 'complex',
        applied_exec_preset: 'p1',
        impl_runtime: 'claude'
      }
    });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.judgement-chip--bound')
    );

    expect(chip.dataset.state).toBe('applied');
  });

  test('keeps a quick fix issue on the 사유 팝업 chip', () => {
    setChipPresetContext({
      bindings: { complex: 'p1', frontend: null, backend: null },
      presets: [PRESET],
      revision: 3
    });

    const card = renderCard({
      complex_reason: 'hard_diagnosis',
      route: 'quick_fix',
      chip_metadata: {}
    });

    expect(card.querySelector('.judgement-chip--bound')).toBeNull();
    expect(card.querySelector('.worker-card__complex')).not.toBeNull();
  });

  test('leaves an unbound chip a popup button', () => {
    const card = renderCard({
      complex_reason: 'hard_diagnosis',
      chip_metadata: {}
    });

    expect(card.querySelector('.judgement-chip--bound')).toBeNull();
  });

  test('draws the area chips right after 복잡', () => {
    const card = renderCard({
      complex_reason: 'hard_diagnosis',
      labels: ['backend', 'frontend']
    });
    const keys = Array.from(card.querySelectorAll('.judgement-chip')).map(
      (chip) => chip.getAttribute('data-chip-key')
    );

    expect(keys).toEqual(['complex', 'frontend', 'backend']);
  });

  test('names the acceptance question in the area chip title', () => {
    const card = renderCard({ labels: ['frontend'] });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('[data-chip-key="frontend"]')
    );

    expect(chip.getAttribute('title')).toBe(
      'frontend: 렌더된 화면으로 acceptance를 판정하는 작업'
    );
  });

  test('never draws a label outside the contract vocabulary', () => {
    const card = renderCard({ labels: ['fullstack'] });

    expect(card.querySelector('.worker-card__area')).toBeNull();
  });

  test('names the area judgement in its popup title', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-b1',
        route: 'spec_backed',
        labels: ['frontend']
      }),
      'frontend'
    );

    expect(content?.title).toBe(
      'frontend: 렌더된 화면으로 acceptance를 판정하는 작업'
    );
  });

  test('sends the area popup to the 칩 탭 for a binding', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-b1',
        route: 'spec_backed',
        labels: ['backend']
      }),
      'backend'
    );

    expect(content?.lines).toEqual(['칩에 프리셋을 매려면 모니터 탭 ⚙ → 칩']);
  });

  test('opens no area popup for a label the bead does not carry', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({ id: 'UI-b1', labels: ['complex'] }),
      'frontend'
    );

    expect(content).toBeNull();
  });

  test('marks the open area chip with aria-expanded', () => {
    const card = renderCard({
      labels: ['frontend'],
      chip_popover: {
        chip_key: 'frontend',
        content: { title: 'frontend', lines: [] }
      }
    });
    const chip = /** @type {HTMLElement} */ (
      card.querySelector('[data-chip-key="frontend"]')
    );

    expect(chip.getAttribute('aria-expanded')).toBe('true');
  });

  test('lists the area chips among the popup keys', () => {
    expect(JUDGEMENT_CHIP_KEYS).toContain('frontend');
    expect(JUDGEMENT_CHIP_KEYS).toContain('backend');
  });

  test('reads a quick fix issue popup with the quick fix binding guidance', () => {
    const content = judgementPopoverContent(
      /** @type {any} */ ({
        id: 'UI-b1',
        route: 'quick_fix',
        complex_reason: 'hard_diagnosis'
      }),
      'complex'
    );

    expect(content?.lines.at(-1)).toBe(
      'quick fix 프리셋을 칩에 매려면 모니터 탭 ⚙ → 칩'
    );
  });
});

describe('external sub-job summary in slot three (UI-q15q §3.5)', () => {
  /**
   * @param {Record<string, number>} counts
   * @param {any[]} [rows]
   * @returns {any}
   */
  function spawned(counts, rows = []) {
    const full = {
      running: 0,
      pending: 0,
      completed: 0,
      failed: 0,
      unknown: 0,
      ...counts
    };
    return {
      total: Object.values(full).reduce((sum, value) => sum + value, 0),
      counts: full,
      rows,
      omitted: 0
    };
  }

  const FAILED_ROW = {
    job_id: '202',
    name: 'run_0b5e2f3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
    rule: 'rule_sort',
    state: 'FAILED',
    submitted_at: '2026-09-21T09:10:00',
    started_at: '2026-09-21T09:11:00',
    ended_at: '2026-09-21T09:30:00',
    exit_code: 1
  };

  /**
   * @param {any[]} jobs
   */
  function renderSpawned(jobs) {
    return renderRow({
      lane: 'queue',
      done: false,
      external_wait: externalWait({ jobs }),
      wait_reasons: [waitReason({ kind: 'external_job' })]
    });
  }

  test('names the registered job and keeps its number in the title', () => {
    const row = renderSpawned([
      slurmJob({ name: 'snake__20260921_090000_ab12' })
    ]);

    const line = row.querySelector('.external-job');
    expect(line?.querySelector('.external-job__name')?.textContent).toBe(
      'snake'
    );
    expect(line?.getAttribute('title')).toContain('42');
  });

  test('draws the count line and the failed names line after the job lines', () => {
    const row = renderSpawned([
      slurmJob({
        spawned: spawned({ completed: 3, running: 1, failed: 1 }, [FAILED_ROW])
      })
    ]);

    const lines = Array.from(row.querySelectorAll('.external-spawned')).map(
      (line) => (line.textContent || '').replace(/\s+/g, ' ').trim()
    );
    expect(lines).toEqual(['하위 잡 5개 · 완료 3 · 실행 1 · 실패 1', '✕ sort']);
    expect(
      row.querySelector('.external-spawned__part--failed')?.textContent
    ).toBe('실패 1');
  });

  test('puts the wildcards of a named sub-job in its title', () => {
    const row = renderSpawned([
      slurmJob({
        spawned: spawned({ failed: 1 }, [
          { ...FAILED_ROW, rule: 'rule_sort_wildcards_sample=A' }
        ])
      })
    ]);

    const name = row.querySelector(
      '.external-spawned__names .external-spawned__name'
    );
    expect(name?.textContent).toBe('sort');
    expect(name?.getAttribute('title')).toBe('wildcards sample=A');
  });

  test('sums two registered jobs into one count line', () => {
    const row = renderSpawned([
      slurmJob({ spawned: spawned({ completed: 2 }, [FAILED_ROW]) }),
      slurmJob({ job_id: '43', spawned: spawned({ failed: 1 }) })
    ]);

    expect(row.querySelectorAll('.external-spawned')).toHaveLength(1);
    expect(row.querySelector('.external-spawned__names')).toBeNull();
  });

  test('keeps the badge on registered jobs only', () => {
    const row = renderSpawned([
      slurmJob({ spawned: spawned({ completed: 4, failed: 2 }, [FAILED_ROW]) })
    ]);

    expect(
      row.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('⏳ 외부 작업');
  });

  test('draws no summary line for an old record', () => {
    const row = renderSpawned([slurmJob()]);

    expect(row.querySelector('.external-spawned')).toBeNull();
  });

  test('draws the same summary on a candidate card', () => {
    const card = renderCandidate({
      external_wait: externalWait({
        jobs: [slurmJob({ spawned: spawned({ running: 2 }) })]
      }),
      wait_reasons: [waitReason({ kind: 'external_job' })]
    });

    expect(
      card.querySelector('.external-spawned__counts')?.textContent
    ).toContain('하위 잡 2개');
  });
});

describe('해결 줄 (UI-9w5l §3.3)', () => {
  const RESOLUTION = '[이어하기]로 같은 세션과 대화해 답한다';

  /** @returns {string[]} */
  function popupLines() {
    return Array.from(mount.querySelectorAll('.chip-popover__lines > li')).map(
      (li) => li.textContent?.trim() || ''
    );
  }

  test('renders the resolution line first for an action_required reason', () => {
    render(
      waitStatusBadge({
        wait_reasons: [
          waitReason({
            kind: 'recovery',
            verdict: 'action_required',
            verdict_reason: {
              code: 'decision',
              message: '사용자의 답변이 필요함'
            },
            resolution: RESOLUTION
          })
        ]
      }),
      mount
    );

    expect(popupLines().slice(0, 2)).toEqual([
      `해결 — ${RESOLUTION}`,
      '사용자의 답변이 필요함'
    ]);
  });

  test('renders the resolution line first on an external reason popup', () => {
    const lines = waitReasonLines(
      waitReason({
        kind: 'external_job',
        verdict: 'action_required',
        verdict_reason: { code: 'wait_key_missing', message: '키 없음' },
        resolution: '[관찰 중단]으로 어긋난 대기를 정리한다'
      })
    );

    render(html`${lines.badge}`, mount);

    expect(popupLines()[0]).toBe(
      '해결 — [관찰 중단]으로 어긋난 대기를 정리한다'
    );
  });

  test('prefers the live conversation resolution over the reason resolution', () => {
    render(
      waitStatusBadge({
        wait_reasons: [
          waitReason({
            kind: 'recovery',
            verdict: 'action_required',
            verdict_reason: { code: 'decision', message: '확인 필요' },
            resolution: RESOLUTION
          })
        ],
        interactive_sessions: [
          interactiveView({ kind: 'resolve', discord_url: null })
        ]
      }),
      mount
    );

    expect(popupLines()[0]).toBe(
      '해결 — [이어하기]로 맥의 대화 세션 창을 앞으로 불러 대화를 이어간다'
    );
  });

  test('points the resolution line at Discord when the conversation has a link', () => {
    render(
      waitStatusBadge({
        wait_reasons: [
          waitReason({
            kind: 'recovery',
            verdict: 'action_required',
            resolution: RESOLUTION
          })
        ],
        interactive_sessions: [
          interactiveView({
            discord_state: 'ready',
            discord_url: 'https://discord.com/channels/1/2'
          })
        ]
      }),
      mount
    );

    expect(popupLines()[0]).toBe('해결 — ↗ Discord에서 대화를 이어간다');
  });

  test('draws no resolution line for a reason without one', () => {
    render(
      waitStatusBadge({
        wait_reasons: [
          waitReason({
            kind: 'recovery',
            verdict: 'action_required',
            verdict_reason: {
              code: 'decision',
              message: '사용자의 답변이 필요함'
            }
          })
        ]
      }),
      mount
    );

    expect(popupLines().some((line) => line.startsWith('해결 —'))).toBe(false);
  });

  test('draws no resolution line for a normal reason', () => {
    render(
      waitStatusBadge({
        wait_reasons: [waitReason({ resolution: RESOLUTION })]
      }),
      mount
    );

    expect(popupLines().some((line) => line.startsWith('해결 —'))).toBe(false);
  });

  test('puts the resolution line before the release in the detail body', () => {
    const lines = waitReasonLines(
      waitReason({
        kind: 'external_job',
        verdict: 'action_required',
        verdict_reason: { code: 'wait_key_missing', message: '키 없음' },
        release: '재개 중',
        resolution: '상세 패널의 [대기 해제]로 어긋난 대기를 정리한다'
      }),
      { surface: 'detail' }
    );

    render(html`${lines.body}`, mount);

    expect(
      Array.from(mount.querySelectorAll('.wait-reason__lines > div')).map(
        (div) => div.className.trim()
      )
    ).toEqual([
      'wait-reason__headline',
      'wait-reason__resolution',
      'wait-reason__release'
    ]);
    expect(
      mount.querySelector('.wait-reason__resolution')?.textContent?.trim()
    ).toBe('해결 — 상세 패널의 [대기 해제]로 어긋난 대기를 정리한다');
  });

  test('prefers the live conversation resolution on an external wait card', () => {
    const parts = externalWaitCardParts(
      /** @type {any} */ ({
        id: 'A-1',
        wait_reasons: [
          waitReason({
            kind: 'external_job',
            verdict: 'action_required',
            verdict_reason: {
              code: 'takeover_unresolved',
              message: '바로 실행 결과 확인 필요'
            },
            resolution: '[세션에서 해결]로 해결 세션을 연다'
          })
        ],
        interactive_sessions: [
          interactiveView({
            kind: 'resolve',
            discord_state: 'ready',
            discord_url: 'https://discord.com/channels/1/2'
          })
        ]
      })
    );

    render(html`${parts.badge}`, mount);

    expect(popupLines()[0]).toBe('해결 — ↗ Discord에서 대화를 이어간다');
  });

  test('moves the auto-resume refusal sentence into the resolution line', () => {
    const hold = {
      kind: /** @type {const} */ ('outage'),
      detail: 'overloaded_529',
      auto_resume_refusal: {
        kind: /** @type {const} */ ('permanent'),
        next_at: null,
        reason: 'worktree_missing'
      }
    };
    const badge = autoResumeRefusalBadge(hold);

    render(
      waitStatusBadge({
        held_kind: 'provider_hold',
        hold,
        text: badge?.text,
        verdict: badge?.verdict,
        release: badge?.release
      }),
      mount
    );

    expect(popupLines()[0]).toBe(
      '해결 — ⋯ 다른 작업에서 [Worker에 작업 재개 요청]을 선택하거나 ✕로 내린다'
    );
    expect(popupLines()[1]).toBe('자동 재개를 다시 시도하지 않음');
  });
});

describe('session-inquiry entries (UI-gske §3.4)', () => {
  /** @type {HTMLElement} */
  let host;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    host.remove();
  });

  /**
   * @param {Record<string, any>} [patch]
   */
  function inquiryReason(patch = {}) {
    return waitReason({
      kind: 'awaiting_user',
      subject: {
        bead_id: 'session-inquiry:si-0123456789ab',
        root_dir: '/repo'
      },
      headline: '사람 필요 · 보관 main/sync-1',
      subject_label: '보관 main/sync-1',
      targets: [],
      ...patch
    });
  }

  test('counts an open row as unresolved on the 저장소 작업 strip', () => {
    const model = repoOpsStripModel(
      [],
      [],
      [
        { id: 'si-0123456789ab', state: 'waiting' },
        { id: 'si-0123456789ac', state: 'held' },
        { id: 'si-0123456789ad', state: 'closed' }
      ]
    );

    expect(model?.unresolved).toBe(2);
    expect(model?.badge.label).toBe('해결 필요 2');
  });

  test('names the entry by its ref instead of the row key', () => {
    render(
      blockedSummaryTemplate([
        { root_dir: '/repo', name: 'repo', wait_reasons: [inquiryReason()] }
      ]),
      host
    );

    const text = host.querySelector('.wait-summary__item')?.textContent || '';
    expect(text).toContain('보관 main/sync-1');
    expect(text).not.toContain('session-inquiry:');
  });

  test('opens the drawer at the row instead of scrolling to a card', () => {
    const open_inquiry = vi.fn();
    const reveal = vi.fn();
    render(
      blockedSummaryTemplate(
        [{ root_dir: '/repo', name: 'repo', wait_reasons: [inquiryReason()] }],
        reveal,
        open_inquiry
      ),
      host
    );

    /** @type {HTMLElement} */ (
      host.querySelector('.wait-summary__item')
    ).click();

    expect(open_inquiry).toHaveBeenCalledWith('/repo', 'si-0123456789ab');
    expect(reveal).not.toHaveBeenCalled();
  });

  test('groups the entry under 확인 필요', () => {
    const summary = blockedSummary([
      { root_dir: '/repo', wait_reasons: [inquiryReason()] }
    ]);

    expect(summary.groups.map((group) => group.label)).toEqual(['확인 필요']);
  });
});

describe('quickFixLanded (UI-1eag §3.1)', () => {
  test.each([
    'repo_operations',
    'post_merge_jobs',
    'branch_cleanup',
    'parent_close'
  ])('reads a quick_fix attempt at the %s cursor as landed', (cursor) => {
    const attempt = {
      quickfix_lane: true,
      quickfix_landing: { cursor, head_sha: 'a'.repeat(40), reason: null }
    };

    const landed = quickFixLanded(attempt);

    expect(landed).toBe(true);
  });

  test('reads a quick_fix attempt still at base containment as not landed', () => {
    const attempt = {
      quickfix_lane: true,
      quickfix_landing: {
        cursor: 'base_containment',
        head_sha: 'a'.repeat(40),
        reason: null
      }
    };

    const landed = quickFixLanded(attempt);

    expect(landed).toBe(false);
  });
});

describe('wait detail parts for a failed tile (UI-lx9o §4.2)', () => {
  test('carries the popup facts apart with bare other-reason lines', () => {
    const since = NOW - 60 * 60 * 1000;

    const parts = waitDetailParts({
      held_kind: null,
      wait_reasons: [
        waitReason({
          kind: 'recovery',
          verdict: 'action_required',
          verdict_reason: { code: 'check_overdue', message: '확인 지연' },
          resolution: '[이어하기]로 다시 이어간다',
          release: '이어가면 풀린다',
          since,
          targets: []
        }),
        waitReason()
      ],
      now: NOW
    });

    expect(parts).toEqual({
      anchor: expect.any(String),
      resolution: '해결 — [이어하기]로 다시 이어간다',
      verdict_reason: '확인 지연',
      inquiry: '',
      release: '이어가면 풀린다',
      others: [expect.stringContaining('A-2 완료를 기다림')],
      clocks: [`대기 시작 ${formatClockLocal(since, NOW)}`]
    });
  });

  test('returns null when the card carries no wait row', () => {
    expect(
      waitDetailParts({ held_kind: null, wait_reasons: [], now: NOW })
    ).toBe(null);
  });
});

describe('prerequisites a person has to queue (UI-ntsg §4)', () => {
  const PREDECESSORS = [
    { id: 'UI-b', label: '⛓ UI-b', title: '선행 문장', openable: true },
    { id: 'UI-c', label: '⛓ UI-c', title: '다른 선행', openable: true }
  ];

  /** @param {HTMLElement} card */
  function predecessorChips(card) {
    return Array.from(card.querySelectorAll('.worker-dep--pred'), (chip) => [
      chip.textContent?.trim(),
      chip.getAttribute('title')
    ]);
  }

  test.each([
    [
      'candidate',
      (/** @type {any} */ item) =>
        renderCandidate({ ...item, lane: 'candidate' })
    ],
    [
      'waiting',
      (/** @type {any} */ item) =>
        renderRow({ ...item, lane: 'queue', done: false })
    ]
  ])('marks only that prerequisite on a %s card', (_lane, draw) => {
    const card = draw({
      dependency_chips: { predecessors: PREDECESSORS },
      unplaced_prerequisites: ['UI-b']
    });

    expect(predecessorChips(card)).toEqual([
      ['⛓ UI-b 📥', '선행 문장\n대기열에 직접 올려야 합니다'],
      ['⛓ UI-c', '다른 선행']
    ]);
  });

  test('keeps the spec mark beside another prerequisite', () => {
    const card = renderCandidate({
      dependency_chips: { predecessors: PREDECESSORS },
      unplaced_prerequisites: ['UI-b'],
      spec_authoring_actions: [
        {
          bead_id: 'UI-c',
          root_dir: '/repo',
          expected_revision: 1,
          live: false,
          self: false,
          session: null
        }
      ]
    });

    expect(predecessorChips(card).map(([label]) => label)).toEqual([
      '⛓ UI-b 📥',
      '⛓ UI-c ✍️'
    ]);
  });

  test.each([
    [['UI-a'], 'UI-a 작업이 기다림 · 대기열에 직접 올리세요'],
    [['UI-a', 'UI-z'], 'UI-a, UI-z 작업이 기다림 · 대기열에 직접 올리세요']
  ])('names the work that waits for the card: %j', (waiters, sentence) => {
    const card = renderCandidate({ placement_waiters: waiters });

    expect(
      card.querySelector('.worker-card__reason')?.textContent?.trim()
    ).toBe(sentence);
    expect(
      card.querySelector('.worker-card__foot .worker-card__place')
    ).not.toBeNull();
  });

  test('draws one line when the placement reason of the follow-up comes too', () => {
    const card = renderCandidate({
      placement_waiters: ['UI-a'],
      followup_placement: {
        reason: '자동 배치 꺼짐 · 대기열에 직접 올리세요',
        cancellable: false
      }
    });

    expect(
      Array.from(card.querySelectorAll('.worker-card__reason'), (line) =>
        line.textContent?.trim()
      )
    ).toEqual(['UI-a 작업이 기다림 · 대기열에 직접 올리세요']);
  });

  test('keeps the placement reason of a follow-up nothing waits for', () => {
    const card = renderCandidate({
      followup_placement: {
        reason: '자동 배치 꺼짐 · 대기열에 직접 올리세요',
        cancellable: false
      }
    });

    expect(
      card.querySelector('.worker-card__reason')?.textContent?.trim()
    ).toBe('자동 배치 꺼짐 · 대기열에 직접 올리세요');
  });

  test('draws neither mark nor line without material', () => {
    const card = renderCandidate({
      dependency_chips: { predecessors: PREDECESSORS }
    });

    expect(card.textContent).not.toContain('📥');
    expect(card.querySelector('.worker-card__reason')).toBeNull();
  });
});
