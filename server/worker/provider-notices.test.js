import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  createFakeChannel,
  startReserved,
  stopAttempt
} from './provider-notices-fixture.js';
import { createQueueStore } from './queue-store.js';

const WS = '/tmp/example-workspace/dotfiles';
const OTHER = '/tmp/example-workspace/beads-ui';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = new Date(2026, 11, 24, 21, 0).getTime();

/** @type {string} */
let root;
let clock = START;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-provider-notices-'));
  vi.stubEnv('XDG_STATE_HOME', root);
  clock = START;
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(root);
});

/**
 * One running server with two workspaces, and the channel it posts to.
 *
 * @param {Parameters<typeof createFakeChannel>[0]} [options]
 */
function setup(options = {}) {
  const channel = createFakeChannel({
    now: () => clock,
    accounts: [
      { key: 'a@example.com', email: 'a@example.com', alias: '계정A' },
      { key: 'b@example.com', email: 'b@example.com', alias: '계정B' }
    ],
    ...options
  });
  const store = createQueueStore({ now: () => clock });
  const boot = () => {
    const server = channel.start();
    return {
      ...server,
      ws: server.join(WS, store),
      other: server.join(OTHER, store)
    };
  };
  return { channel, store, boot, ...boot() };
}

describe('groups', () => {
  test('writes the waiting issues of one account into one post', async () => {
    const env = setup({
      titles: { 'dotfiles-1': '첫 이슈', 'UI-1': '둘째 이슈' }
    });
    const resets_at = START + 2 * 60 * MINUTE;

    stopAttempt(env.store, WS, 'dotfiles-1', { at: clock, resets_at });
    env.ws.providerChanged();
    stopAttempt(env.store, OTHER, 'UI-1', {
      at: clock,
      resets_at,
      model: 'fable'
    });
    env.other.providerChanged();
    await env.channel.idle();

    expect(env.channel.posts).toEqual([
      {
        text: [
          '🤖 ⏳ 공급자 대기 — Claude · a@example.com (계정A) 사용량 한도',
          '풀리는 시각: 12월 24일 23:00',
          '· dotfiles · dotfiles-1 첫 이슈',
          '· beads-ui · UI-1 둘째 이슈'
        ].join('\n'),
        edits: 1,
        mention: false
      }
    ]);
  });

  test('writes each reset beside its issue when they differ', async () => {
    const env = setup();

    stopAttempt(env.store, WS, 'dotfiles-1', {
      at: clock,
      resets_at: START + 60 * MINUTE
    });
    stopAttempt(env.store, WS, 'dotfiles-2', {
      at: clock,
      model: 'fable',
      resets_at: START + 3 * DAY
    });
    env.ws.providerChanged();
    await env.channel.idle();

    expect(env.channel.posts[0].text.split('\n').slice(1)).toEqual([
      '· dotfiles · dotfiles-1 · 풀리는 시각 12월 24일 22:00',
      '· dotfiles · dotfiles-2 · 풀리는 시각 12월 27일 21:00'
    ]);
  });

  test('groups an outage by its provider, whatever the account', async () => {
    const env = setup();

    stopAttempt(env.store, WS, 'dotfiles-1', {
      at: clock,
      detail: 'overloaded_529'
    });
    stopAttempt(env.store, WS, 'dotfiles-2', {
      at: clock,
      detail: 'overloaded_529',
      account: null
    });
    env.ws.providerChanged();
    await env.channel.idle();

    expect(env.channel.posts.map((post) => post.text)).toEqual([
      [
        '🤖 ⏳ 공급자 대기 — Claude 과부하 (overloaded_529)',
        '· dotfiles · dotfiles-1',
        '· dotfiles · dotfiles-2'
      ].join('\n')
    ]);
  });

  test('marks an issue whose delegated run met the limit', async () => {
    const env = setup();

    stopAttempt(env.store, WS, 'dotfiles-1', {
      at: clock,
      runner: 'codex',
      account: 'codex@example.com',
      leaf: true
    });
    env.ws.providerChanged();
    await env.channel.idle();

    expect(env.channel.posts[0].text.split('\n')).toEqual([
      '🤖 ⏳ 공급자 대기 — Codex · codex@example.com 사용량 한도',
      '· dotfiles · dotfiles-1 · 하위 실행'
    ]);
  });

  test('names ten issues and counts the rest', async () => {
    const env = setup();

    for (let index = 1; index <= 12; index += 1) {
      stopAttempt(env.store, WS, `dotfiles-${index}`, { at: clock });
    }
    env.ws.providerChanged();
    await env.channel.idle();

    const lines = env.channel.posts[0].text.split('\n');
    expect(lines).toHaveLength(12);
    expect(lines.at(-1)).toBe('외 2건');
  });

  test('names the account an issue moved to after it had waited', async () => {
    const env = setup();
    env.store.setProviderLimitPolicy(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'switch', accounts: ['b@example.com'] }
    });
    const attempt_id = stopAttempt(env.store, WS, 'dotfiles-1', {
      at: clock,
      switch_to: null
    });
    env.ws.providerChanged();
    clock += 112 * MINUTE;

    env.store.switchHeldProviderAttempts(WS, {
      runner: 'claude',
      generation: 1,
      model: 'opus',
      account: 'a@example.com',
      candidate_account: 'b@example.com'
    });
    startReserved(env.store, WS, attempt_id, clock);
    env.ws.providerChanged();
    await env.channel.idle();

    expect(env.channel.posts.map((post) => post.text)).toEqual([
      expect.stringContaining('기다리는 이슈 없음'),
      [
        '🤖 ✅ 공급자 회복 — Claude · a@example.com (계정A)',
        '기다린 시간: 1시간 52분',
        '다시 시작: dotfiles · dotfiles-1 · a@example.com (계정A) → b@example.com (계정B)'
      ].join('\n')
    ]);
  });
});

describe('issues that stop waiting without a resume', () => {
  test.each([
    [
      'took down',
      (/** @type {ReturnType<typeof setup>} */ env, /** @type {string} */ id) =>
        env.store.withdrawAttempt(WS, {
          attempt_id: id,
          from_status: 'paused',
          at: clock
        })
    ],
    [
      'started again by hand',
      (/** @type {ReturnType<typeof setup>} */ env, /** @type {string} */ id) =>
        env.store.appendAttempt(WS, {
          expected_revision: env.store.snapshot(WS).revision,
          attempt: {
            attempt_id: 'dotfiles-1-2',
            bead_id: 'dotfiles-1',
            status: 'running',
            started_at: clock,
            resumed_from: id
          }
        })
    ]
  ])('lets go of an issue a person %s', async (_label, act) => {
    const env = setup();
    const attempt_id = stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.ws.providerChanged();
    await env.channel.idle();

    act(env, attempt_id);
    stopAttempt(env.store, OTHER, 'UI-1', { at: clock });
    env.other.providerChanged();
    await env.channel.idle();

    expect(
      env.channel.posts.map((post) => post.text.split('\n').at(-1))
    ).toEqual(['기다리는 이슈 없음', '· beads-ui · UI-1']);
  });
});

describe('what happened unannounced', () => {
  test('stays silent about the holds a first start finds', async () => {
    const channel = createFakeChannel({ now: () => clock });
    const store = createQueueStore({ now: () => clock });
    stopAttempt(store, WS, 'dotfiles-1', { at: clock });

    channel.start().join(WS, store);
    await channel.idle();

    expect(channel.posts).toEqual([]);
  });

  test('stays silent about a hold that came while notifications were off', async () => {
    const env = setup();
    env.channel.section.enabled = false;
    stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.ws.providerChanged();
    await env.channel.idle();

    env.channel.section.enabled = true;
    stopAttempt(env.store, OTHER, 'UI-1', { at: clock });
    env.other.providerChanged();
    await env.channel.idle();

    expect(
      env.channel.posts.map((post) => post.text.split('\n').slice(1))
    ).toEqual([['· beads-ui · UI-1']]);
  });
});

describe('restarts and lost answers', () => {
  test('writes a later issue into a post whose last edit was given up', async () => {
    const env = setup();
    stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.ws.providerChanged();
    await env.channel.idle();
    env.channel.answers.push('refused', 'refused', 'refused');
    stopAttempt(env.store, WS, 'dotfiles-2', { at: clock });
    env.ws.providerChanged();
    await env.channel.idle();
    expect(env.channel.posts[0].text).not.toContain('dotfiles-2');

    const server = env.boot();
    await env.channel.idle();
    const repeated = env.channel.posts[0].text;
    stopAttempt(env.store, WS, 'dotfiles-3', { at: clock });
    server.ws.providerChanged();
    await env.channel.idle();

    expect(repeated).not.toContain('dotfiles-2');
    expect(env.channel.posts).toHaveLength(1);
    expect(env.channel.posts[0].text).toContain('dotfiles-2');
    expect(env.channel.posts[0].text).toContain('dotfiles-3');
  });

  test.each([
    ['its first post has no number', 'lost'],
    ['the transport cannot edit', 'cli']
  ])('posts only the later issue when %s', async (_label, transport) => {
    const env = setup();
    if (transport === 'cli') {
      env.channel.section.cmd = ['notify-me'];
    } else {
      env.channel.answers.push('lost');
    }
    stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.ws.providerChanged();
    await env.channel.idle();

    stopAttempt(env.store, WS, 'dotfiles-2', { at: clock });
    env.ws.providerChanged();
    await env.channel.idle();

    expect(
      env.channel.posts.map((post) => post.text.split('\n').slice(1))
    ).toEqual([['· dotfiles · dotfiles-1'], ['· dotfiles · dotfiles-2']]);
  });

  test('keeps the post of an issue that waits longer than thirty days', async () => {
    const env = setup();
    stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.ws.providerChanged();
    await env.channel.idle();
    clock += 31 * DAY;
    env.notices.see('an unrelated event');

    const server = env.boot();
    stopAttempt(env.store, WS, 'dotfiles-2', { at: clock });
    server.ws.providerChanged();
    await env.channel.idle();

    expect(env.channel.posts).toHaveLength(1);
    expect(env.channel.posts[0].text).toContain('dotfiles-2');
  });
});

describe('a resume refused for good', () => {
  /**
   * @param {ReturnType<typeof setup>} env
   * @param {string} reason
   */
  function refuse(env, reason) {
    const attempt_id = stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.store.updateAttempt(WS, {
      attempt_id,
      patch: {
        auto_resume_refused: reason,
        auto_resume_refusal: {
          at: clock,
          count: 1,
          kind: 'permanent',
          next_at: null
        }
      }
    });
    const target = env.store.snapshot(WS).provider_hold.claude.targets[0];
    env.store.providerHolds.remove(String(target.target_id));
    env.store.settleProviderMembers(WS);
    env.store.consumeAutoResumePending(
      WS,
      env.store.snapshot(WS).auto_resume_pending[0]
    );
    env.ws.providerChanged();
  }

  test('rings with the reason and the next step', async () => {
    const env = setup({ titles: { 'dotfiles-1': '첫 이슈' } });

    refuse(env, 'prior_session_unavailable');
    await env.channel.idle();

    expect(env.channel.posts).toEqual([
      {
        text: [
          '🤖 🚨 자동 재개 실패 — dotfiles-1 첫 이슈',
          '이유: 이전 대화를 이어갈 수 없음 (prior_session_unavailable)',
          '계정: Claude · a@example.com (계정A)',
          '할 일: Worker 화면의 ⋯ 다른 작업에서 [Worker에 작업 재개 요청]을 눌러 주세요',
          '리포: dotfiles'
        ].join('\n'),
        edits: 0,
        mention: true
      }
    ]);
  });

  test.each([
    [
      'waits for the answer',
      async () => ({ questions: ['q-1'], waiting: true }),
      false
    ],
    [
      'only shows an old question that ended',
      async () => ({ questions: ['q-0'], waiting: false }),
      true
    ],
    ['does not exist', async () => null, true],
    [
      'cannot be read',
      async () => {
        throw new Error('hub unavailable');
      },
      true
    ]
  ])(
    'decides on the mention when the thread %s',
    async (_label, asked, mention) => {
      const env = setup({ asked });

      refuse(env, 'awaiting_user');
      await env.channel.idle();

      expect(env.channel.posts.map((post) => post.mention)).toEqual([mention]);
    }
  );
});

describe('the question of a refused resume', () => {
  /** @param {{ questions: string[], waiting: boolean }} later */
  function answers(later) {
    let looks = 0;
    return async () => {
      looks += 1;
      return looks < 3 ? { questions: ['q-0'], waiting: false } : later;
    };
  }

  /** @param {ReturnType<typeof setup>} env */
  function refuse(env) {
    const attempt_id = stopAttempt(env.store, WS, 'dotfiles-1', {
      at: clock,
      detail: 'credential'
    });
    const target = env.store.snapshot(WS).provider_hold.claude.targets[0];
    env.store.providerHolds.remove(String(target.target_id));
    env.store.settleProviderMembers(WS);
    env.store.consumeAutoResumePending(
      WS,
      env.store.snapshot(WS).auto_resume_pending[0]
    );
    env.store.updateAttempt(WS, {
      attempt_id,
      patch: { auto_resume_refused: 'awaiting_user' }
    });
    env.ws.providerChanged();
    return attempt_id;
  }

  test('counts although it came late and was answered at once', async () => {
    const env = setup({
      asked: answers({ questions: ['q-1', 'q-0'], waiting: false })
    });

    refuse(env);
    await env.channel.idle();

    expect(env.channel.posts.map((post) => post.mention)).toEqual([false]);
  });

  test('rings nobody once the issue went on', async () => {
    /** @type {() => void} */
    let goOn = () => {};
    const env = setup({
      asked: async () => {
        goOn();
        return { questions: [], waiting: false };
      }
    });
    const attempt_id = refuse(env);
    goOn = () => {
      goOn = () => {};
      env.store.updateAttempt(WS, { attempt_id, patch: { status: 'done' } });
      env.ws.providerChanged();
    };

    await env.channel.idle();

    expect(env.channel.posts.map((post) => post.mention)).toEqual([false]);
  });
});

describe('a delegated review the Worker gave up', () => {
  /** @param {'unconfirmed'|'completed'} state */
  function reviewed(state) {
    const env = setup();
    const attempt_id = stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.ws.providerChanged();
    const target = env.store.snapshot(WS).provider_hold.claude.targets[0];
    env.store.providerHolds.remove(String(target.target_id));
    env.store.settleProviderMembers(WS);
    env.store.consumeAutoResumePending(
      WS,
      env.store.snapshot(WS).auto_resume_pending[0]
    );
    env.store.updateAttempt(WS, {
      attempt_id,
      patch: {
        status: state === 'unconfirmed' ? 'waiting' : 'paused',
        cause: 'session_recovery_wait',
        cause_detail: {
          recovery: { reason: 'provider', disposition: 'wait' },
          agy_review: /** @type {any} */ ({
            stage: 'implementation_review',
            state,
            reason: 'no_progress',
            model: 'neon',
            reservation: null
          })
        }
      }
    });
    env.ws.providerChanged();
    return env;
  }

  test('rings with its reason', async () => {
    const env = reviewed('unconfirmed');

    await env.channel.idle();

    expect(
      env.store.snapshot(WS).attempts['dotfiles-1-1'].cause_detail?.agy_review
    ).toMatchObject({ state: 'unconfirmed' });
    expect(env.channel.posts.map((post) => post.mention)).toEqual([
      false,
      true
    ]);
    expect(env.channel.posts[1].text).toContain('(no_progress)');
  });

  test('rings for none that is complete', async () => {
    const env = reviewed('completed');

    await env.channel.idle();

    expect(env.channel.posts).toHaveLength(1);
    expect(env.channel.posts[0].text).toContain('기다리는 이슈 없음');
  });
});

describe('a reserved resume that fails', () => {
  /** @param {ReturnType<typeof setup>} env */
  function reserve(env) {
    env.store.setProviderLimitPolicy(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'switch', accounts: ['b@example.com'] }
    });
    return stopAttempt(env.store, WS, 'dotfiles-1', {
      at: clock,
      switch_to: 'b@example.com'
    });
  }

  test('counts as waiting while its start is retried, then as recovered', async () => {
    const env = setup();
    const attempt_id = reserve(env);
    const child_id = startReserved(env.store, WS, attempt_id, clock, {
      started_at: null,
      status: 'retry_wait',
      cause: 'spawn_failed',
      retry: /** @type {any} */ ({ cause: 'spawn_failed', attempts: 1, max: 3 })
    });
    env.ws.providerChanged();

    clock += MINUTE;
    env.store.appendAttempt(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'dotfiles-1-3',
        bead_id: 'dotfiles-1',
        runner: 'claude',
        claude_account: 'b@example.com',
        status: 'running',
        started_at: clock,
        // A fresh dispatch names only the first rung.
        retry: /** @type {any} */ ({
          cause: 'spawn_failed',
          attempts: 1,
          max: 3,
          origin_attempt_id: child_id
        })
      }
    });
    env.ws.providerChanged();
    await env.channel.idle();

    expect(
      env.channel.posts.map((post) => post.text.split('\n')[0].slice(3, 12))
    ).toEqual(['⏳ 공급자 대기 ', '✅ 공급자 회복 ']);
  });

  test('rings once when the retries of its start are over', async () => {
    const env = setup();
    const attempt_id = reserve(env);
    const child_id = startReserved(env.store, WS, attempt_id, clock, {
      started_at: null,
      status: 'failed',
      cause: 'spawn_failed'
    });
    env.ws.providerChanged();

    env.store.updateAttempt(WS, {
      attempt_id,
      patch: { auto_resume_refused: 'spawn_failed' }
    });
    env.ws.providerChanged();
    await env.channel.idle();

    expect(child_id).toBeDefined();
    expect(env.channel.posts).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('이유: spawn_failed'),
        mention: true
      })
    ]);
  });

  test('rings after a restart that cut off the substitute of a missing conversation', async () => {
    const env = setup();
    const attempt_id = reserve(env);
    const child_id = startReserved(env.store, WS, attempt_id, clock);
    env.ws.providerChanged();
    env.store.updateAttempt(WS, {
      attempt_id: child_id,
      patch: { status: 'failed', cause: 'resume_failed:transcript_missing' }
    });
    env.ws.providerChanged();
    await env.channel.idle();
    const before = env.channel.posts.length;

    env.boot();
    await env.channel.idle();
    env.boot();
    await env.channel.idle();

    expect(before).toBe(1);
    expect(env.channel.posts.map((post) => post.mention)).toEqual([
      false,
      true
    ]);
  });

  test('leaves a resume a person clicked to the ordinary posts', async () => {
    const env = setup();
    const attempt_id = stopAttempt(env.store, WS, 'dotfiles-1', { at: clock });
    env.ws.providerChanged();
    const target = env.store.snapshot(WS).provider_hold.claude.targets[0];
    env.store.providerHolds.remove(String(target.target_id));
    env.store.settleProviderMembers(WS);

    startReserved(env.store, WS, attempt_id, clock, { resumed_by_hand: true });
    env.ws.providerChanged();
    await env.channel.idle();

    expect(env.channel.posts).toHaveLength(1);
    expect(env.channel.posts[0].text).toContain('기다리는 이슈 없음');
  });

  test('says nothing about a missing conversation until its substitute ended', async () => {
    const env = setup();
    const attempt_id = reserve(env);
    const child_id = startReserved(env.store, WS, attempt_id, clock);
    env.ws.providerChanged();
    env.store.updateAttempt(WS, {
      attempt_id: child_id,
      patch: { status: 'failed', cause: 'resume_failed:transcript_missing' }
    });
    env.ws.providerChanged();
    await env.channel.idle();
    expect(env.channel.posts).toHaveLength(1);

    env.ws.providerChanged({
      refused: { attempt_id: child_id, reason: 'worktree_missing' }
    });
    await env.channel.idle();

    expect(env.channel.posts.map((post) => post.mention)).toEqual([
      false,
      true
    ]);
    expect(env.channel.posts[1].text).toContain('(worktree_missing)');
  });
});
