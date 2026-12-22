import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import contract from '../../generated/contracts/worker-continuity.json' with { type: 'json' };
import { createBdMetadata } from './bd-metadata.js';
import { createHistoryFeed } from './history-feed.js';
import {
  hubAttemptDirectory,
  readHubRecord,
  writeHubRecord
} from './hub-attempt.js';
import { createNoticeOwner } from './notice-owner.js';
import { createQueueStore } from './queue-store.js';
import * as deliveries from './worker-delivery.js';
import * as sessions from './worker-session.js';

const ROOT = '/workspace/repo';
const ID = 'UI-1-attempt';
const SID = '019f0327-4d2d-7f20-9c49-bda55c63e03c';
const BEAD = 'UI-1';
beforeEach(() => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-sessions-'));
  vi.stubEnv('XDG_STATE_HOME', state);
  return () => {
    vi.unstubAllEnvs();
    fs.rmSync(state, { recursive: true, force: true });
  };
});

/** @param {string} agent
 * @param {boolean} [human]
 */
function fixture(agent, human = false) {
  const store = createQueueStore();
  const dir = hubAttemptDirectory(ROOT, ID);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const control = {
    version: 1,
    agent,
    session_id: SID,
    worktree: ROOT + '/work',
    bead_id: BEAD,
    root_dir: ROOT,
    attempt_id: ID,
    active: true,
    phase: 'work',
    round: 0,
    slot: ID,
    position: 'implementation',
    decision_ref: ID,
    owner_verified: true,
    authorized: true
  };
  writeHubRecord(dir, 'control.json', control);
  store.appendAttempt(ROOT, {
    expected_revision: store.snapshot(ROOT).revision,
    attempt: /** @type {any} */ ({
      attempt_id: ID,
      bead_id: BEAD,
      status: 'running',
      runner: agent,
      session_id: SID,
      transport: 'hub',
      hub_phase: 'live',
      interactive: { pane_id: 'pane', mux: 'herdr' },
      continuity: { phase: 'work', slot: true },
      ...(human ? { exec: 'session' } : {})
    })
  });
  const current = /** @type {any} */ ({
    state: 'idle',
    dialog: 'none',
    turn: 't1',
    cursor: 80,
    owner: [42, 77],
    generation: 71,
    window_id: 'window',
    question_id: null,
    choices: []
  });
  const operations = /** @type {string[]} */ ([]);
  const inspect = () => readHubRecord(dir, 'control.json', ID);
  let interrupted = false;
  let draft = false;
  const hub = async (/** @type {string} */ op, /** @type {any} */ body) => {
    if (op === 'inspect') {
      return {
        ok: true,
        session_id: SID,
        pane_id: 'pane',
        socket: 'socket',
        terminal: 'terminal',
        agent,
        alive: 'alive'
      };
    }
    if (op === 'observe' || op === 'status') {
      if (draft) {
        return { ok: true, outcome: 'unknown', reason: 'user_typing' };
      }
      return {
        ok: true,
        current: { ...current },
        outcome: body.request_id && interrupted ? 'in_progress' : 'completed',
        request_id: body.request_id,
        operation: inspect().request?.operation
      };
    }
    const row = inspect();
    expect(row.request.request_id).toBe(body.request_id);
    expect([row.session_id, row.generation, row.owner, row.terminal]).toEqual([
      SID,
      71,
      [42, 77],
      'terminal'
    ]);
    operations.push(op);
    interrupted = op === 'pause' && current.state === 'running';
    return {
      ok: true,
      operation: op,
      request_id: body.request_id,
      outcome: interrupted ? 'in_progress' : 'completed'
    };
  };
  const authorize = vi.fn(async () => true);
  const recoveryReady = vi.fn(async () => false);
  const restore = () => {
    const reloaded = createQueueStore();
    reloaded.load(ROOT);
    return sessions.createWorkerSession({
      root_dir: ROOT,
      store: reloaded,
      hub,
      quiescent: () => true,
      recoveryReady,
      authorize
    });
  };
  return {
    hub,
    store,
    restore,
    current,
    operations,
    authorize,
    recoveryReady,
    inspect,
    draft(/** @type {boolean} */ value) {
      draft = value;
    },
    idle() {
      current.state = 'idle';
      interrupted = false;
    }
  };
}

test.each([true, false])(
  'technical_wait releases a quiet slot and resumes one verified handoff for session=%s',
  async (human) => {
    const { store, restore, current, operations, inspect, recoveryReady } =
      fixture('codex', human);
    store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: { worker_decision: { version: 1, outcome: { action: 'wait' } } }
    });
    const worker = restore();

    await worker.observe(ID, { enter: 'recovery_wait' });
    expect(inspect()).toMatchObject({
      phase: 'waiting',
      slot: null,
      authorized: false
    });
    expect(operations).toEqual([]);
    current.turn = 'recovered';
    await worker.observe(ID, { handoff: current.turn });
    expect(operations).toEqual([]);
    recoveryReady.mockResolvedValue(true);
    await restore().observe(ID, { handoff: current.turn });
    await restore().observe(ID, { handoff: current.turn });

    expect(operations).toEqual(['resume']);
    expect(inspect().phase).toBe('work');
  }
);

test('decision_once gives a concurrent pause precedence over a verified technical recovery', async () => {
  const { store, restore, operations, inspect, authorize, recoveryReady } =
    fixture('codex');
  store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { worker_decision: { version: 1, outcome: { action: 'wait' } } }
  });
  const worker = restore();
  await worker.observe(ID, { wait: 'no_progress' });
  recoveryReady.mockResolvedValue(true);
  /** @type {Promise<unknown>[]} */
  const pauses = [];
  authorize.mockImplementationOnce(async () => {
    pauses.push(worker.observe(ID, { pause: true }));
    return true;
  });

  await worker.observe(ID, { handoff: 'verified-recovery' });
  await Promise.all(pauses);
  await restore().observe(ID);

  expect(operations).toEqual(['pause']);
  expect(inspect()).toMatchObject({
    phase: 'paused',
    authorized: false,
    slot: null
  });
});

test.each(['codex', 'claude', 'agy'])(
  'keeps the %s process and consumes each handoff once across a restart',
  async (agent) => {
    const { restore, current, operations, inspect } = fixture(agent);
    const worker = restore();

    for (const turn of ['a', 'b']) {
      current.turn = turn;
      await worker.observe(ID, { enter: 'parked' });
      current.turn += '-answer';
      await worker.observe(ID, { handoff: current.turn });
      await worker.observe(ID, { handoff: current.turn });
    }
    await restore().observe(ID, { handoff: current.turn });

    expect(operations).toEqual(['enter', 'resume', 'enter', 'resume']);
    expect(inspect()).toMatchObject({
      active: true,
      phase: 'work',
      round: 2,
      session_id: SID
    });
  }
);

test.each([false, true])(
  'holds the slot while a pause is uncertain and waits for explicit resume on human=%s',
  async (human) => {
    const { restore, current, operations, inspect, idle, draft } = fixture(
      'codex',
      human
    );
    const worker = restore();
    draft(true);

    await worker.observe(ID, { pause: true });
    expect(inspect()).toMatchObject({ phase: 'pausing', slot: ID });
    draft(false);
    current.state = 'running';
    await worker.observe(ID);
    expect(inspect().slot).toBe(ID);
    idle();
    const restarted = restore();
    await restarted.observe(ID);
    await restarted.observe(ID, { handoff: 'late' });

    expect(inspect()).toMatchObject({
      phase: 'paused',
      slot: null,
      authorized: false
    });
    expect(operations).toEqual(['pause']);
    await restarted.observe(ID, { resume: true });
    expect(operations).toEqual(['pause', 'resume']);
  }
);

test('never resumes an unresolved question or supplies an answer for another generation', async () => {
  const { restore, current, operations, inspect } = fixture('agy', true);
  Object.assign(current, {
    question_id: 'q',
    event_id: 'event',
    choices: ['yes'],
    fingerprint: 'fp',
    dialog: 'ordinary'
  });
  const worker = restore();

  await worker.observe(ID);
  await worker.observe(ID, { pause: true });
  const decision = {
    choice: 'yes',
    question_id: 'q',
    round: 1,
    fingerprint: 'fp',
    evidence_ref: 'event:1'
  };
  current.generation++;
  await worker.observe(ID, { decision });
  expect(inspect().decision).toBeFalsy();
  current.generation--;
  await worker.observe(ID, { decision });
  expect(operations).not.toContain('answer');
  await worker.observe(ID, { resume: true });
  await restore().observe(ID, { decision });

  expect(inspect()).toMatchObject({
    phase: 'conversation',
    question_id: 'q',
    round: 1
  });
  expect(operations).not.toContain('resume');
  expect(operations.filter((action) => action === 'answer')).toHaveLength(1);
});

test.each(['codex', 'claude', 'agy'])(
  'removes an unanswered %s question through the original conditional close once',
  async (agent) => {
    const { restore, current, operations, inspect, draft } = fixture(agent);
    Object.assign(current, {
      question_id: 'q',
      event_id: 'original',
      fingerprint: 'fp',
      choices: ['yes'],
      dialog: 'ordinary',
      question_state: 'open'
    });
    const worker = restore();
    await worker.observe(ID);
    await worker.observe(ID, { pause: true });
    draft(true);

    await worker.observe(ID, { close: 'removed' });
    expect(inspect().active).toBe(true);
    draft(false);
    await restore().observe(ID);
    await restore().observe(ID);

    expect(operations).toEqual(['enter', 'pause', 'close']);
    expect(inspect()).toMatchObject({
      active: false,
      fingerprint: 'fp',
      question_id: 'q',
      last_request: { reason: 'removed' }
    });
  }
);

test.each(['late', 'enter', 'pause', 'observe'])(
  'applies only the original Codex choice and recovers its receipt after %s',
  async (mode) => {
    const { current, operations, inspect, hub, store } = fixture('codex');
    const feed = createHistoryFeed({ workspace_root: ROOT });
    const owner = createNoticeOwner({
      workspace_root: ROOT,
      feed,
      notifier: /** @type {any} */ ({})
    });
    const boundary = {
      version: 1,
      root_dir: ROOT,
      workspace_id: 'repo-1',
      epoch: 'one',
      history_seq: 0,
      hub_seq: 1,
      relay_connected: true,
      reconciled: true,
      state: 'active'
    };
    owner.setBoundary(boundary);
    vi.stubEnv('DISCORD_USER_ID', '48');
    const data = {
      root_dir: ROOT,
      event_id: 'a'.repeat(64),
      reply_id: '45',
      key: 'question',
      bead_id: BEAD,
      attempt_id: ID,
      action_key: 'key',
      question_state: mode === 'late' ? 'closed_unanswered' : 'open',
      window_id: current.window_id,
      session_id: SID,
      generation: current.generation,
      user_id: '48',
      message_id: '47',
      thread_id: '46',
      text: 'yes'
    };
    const event = {
      ...data,
      id: data.event_id,
      discord_id: data.message_id,
      discord: 'sent',
      answer: 'waiting',
      delivery_mode: 'discord_only',
      reply: 'unknown',
      reply_user_id: data.user_id,
      reply_text_sha256: createHash('sha256').update(data.text).digest('hex'),
      reply_current: true,
      kind: 'question'
    };
    const journal = {
      ...event,
      turn: current.turn,
      worker_fingerprint: 'fp',
      source: { continuity: true, agent: 'codex' },
      worker: {
        root_dir: ROOT,
        attempt_id: ID,
        bead_id: BEAD,
        action_key: data.action_key
      }
    };
    let transient = false;
    const statuses = /** @type {string[]} */ ([]);
    const adapter = async (
      /** @type {string} */ op,
      /** @type {any} */ input
    ) => {
      if (op === 'delivery-status') {
        return { ...boundary, mode: 'discord_only', ok: true, events: [event] };
      }
      if (op === 'get') {
        return { ok: true, event: journal };
      }
      if (op === 'observe' && transient && mode === 'observe') {
        throw new Error('temporarily unavailable');
      }
      const result = await hub(op, input);
      if (op === 'status') {
        statuses.push(input.request_id);
        if (transient && mode === 'pause') {
          return { ...result, outcome: 'in_progress' };
        }
      }
      if (op === mode && (op === 'enter' || op === 'pause')) {
        throw new Error('lost operation ack');
      }
      if (op === 'answer') {
        throw new Error('lost');
      }
      return result;
    };
    const boot = () => {
      const service = deliveries.createWorkerDelivery({
        root_dir: ROOT,
        owner,
        store,
        feed,
        hub: adapter
      });
      const worker = sessions.createWorkerSession({
        root_dir: ROOT,
        store,
        hub: adapter,
        quiescent: () => true,
        authorize: async () => true
      });
      service.connect(worker.observe);
      return { service, worker };
    };
    Object.assign(current, {
      question_id: data.key,
      event_id: data.event_id,
      choices: ['yes', 'no'],
      fingerprint: 'fp',
      dialog: 'ordinary',
      question_state: 'open'
    });
    const { service, worker } = boot();
    await worker.observe(ID);
    if (mode !== 'late') {
      if (mode === 'pause') {
        await worker.observe(ID, { pause: true });
      }
      const previous = inspect().request?.request_id;
      transient = true;
      const initial = await service.reply(data);
      expect(initial?.accepted).not.toBe(false);
      if (previous) {
        expect(statuses).toContain(previous);
      }
      transient = false;
      const restored = boot();
      await restored.worker.observe(ID);
      if (mode === 'pause') {
        expect(operations).not.toContain('answer');
        await restored.worker.observe(ID, { resume: true });
      }
      await restored.worker.observe(ID);
      await restored.worker.observe(ID);

      expect((await restored.service.reply(data))?.accepted).toBe(true);
      expect(restored.service.replyStatus(data)?.accepted).toBe(true);
      expect(inspect().last_request.choice).toBe('yes');
      expect(operations.filter((op) => op === 'answer')).toHaveLength(1);
      return;
    }
    await worker.observe(ID, { pause: true });
    Object.assign(current, {
      dialog: 'none',
      question_state: data.question_state,
      cursor: 123
    });

    expect((await service.reply({ ...data, text: 'no' }))?.accepted).toBe(
      false
    );
    expect((await service.reply(data))?.accepted).toBe(true);
    expect(inspect().decision.choice).toBe('yes');
    expect(operations).toEqual(['enter', 'pause']);
    const restored = boot();
    await restored.worker.observe(ID, { resume: true });
    const request = inspect().request;
    await boot().worker.observe(ID);
    await boot().worker.observe(ID);

    expect(request).toMatchObject({
      operation: 'answer',
      choice: 'yes',
      source: 'user',
      evidence_ref: data.event_id + ':' + data.reply_id
    });
    expect(operations).toEqual(['enter', 'pause', 'answer']);
    expect(inspect().last_request.request_id).toBe(request.request_id);
    expect(boot().service.replyStatus(data)?.accepted).toBe(true);
  }
);

test.each(['active', 'prepared'])(
  'refreshes the latest PR implementation with only Claude ready (%s)',
  async (state) => {
    const { store } = fixture('claude');
    store.moveToPrWait(ROOT, {
      bead_id: BEAD,
      attempt_id: ID,
      patch: { status: 'done', started_at: 100 }
    });
    store.appendAttempt(ROOT, {
      expected_revision: store.snapshot(ROOT).revision,
      attempt: {
        attempt_id: 'old',
        bead_id: BEAD,
        status: 'failed',
        started_at: 20
      }
    });
    store.upsertReviewSessionAttempt(ROOT, {
      attempt_id: 'review',
      patch: {
        bead_id: BEAD,
        kind: 'review_session',
        status: 'running',
        started_at: 200,
        authority_id: 'authority-1',
        head_sha: 'a'.repeat(40)
      }
    });
    const feed = createHistoryFeed({ workspace_root: ROOT });
    const owner = createNoticeOwner({
      workspace_root: ROOT,
      feed,
      notifier: /** @type {any} */ ({})
    });
    const boundary = {
      version: 1,
      root_dir: ROOT,
      workspace_id: 'repo-1',
      epoch: 'one',
      history_seq: 0,
      hub_seq: 1,
      relay_connected: true,
      reconciled: true,
      state
    };
    owner.setBoundary(boundary);
    const url = 'https://discord.com/channels/123/456';
    const service = deliveries.createWorkerDelivery({
      root_dir: ROOT,
      store,
      feed,
      owner,
      hub: async (op) => {
        if (op === 'capabilities') {
          return {
            ok: true,
            protocol: 1,
            delivery: { version: 1 },
            worker_continuity: contract.worker_continuity
          };
        }
        if (op === 'probe') {
          return { ok: true, version: 1, ready: true, agents: ['claude'] };
        }
        return {
          ok: true,
          ...boundary,
          mode: 'discord_only',
          cursor: 2,
          events: [
            {
              delivery_mode: 'discord_only',
              thread_state: 'linked',
              url,
              discord: 'failed',
              undelivered: true
            }
          ]
        };
      }
    });

    await service.refresh();

    expect(service.state()).toBe('active');
    const queue = store.snapshot(ROOT);
    expect(queue.attempts[ID].discord_delivery).toEqual({
      state: 'failed',
      url
    });
    expect(queue.attempts.old.discord_delivery).toBeUndefined();
    expect(queue.attempts.review.discord_delivery).toBeUndefined();
  }
);

test('checks the owner again before applying the continuation', async () => {
  const { restore, authorize, operations, inspect } = fixture('claude');
  const worker = restore();
  await worker.observe(ID, { enter: 'parked' });
  authorize.mockResolvedValue(false);

  await worker.observe(ID, { handoff: 'valid' });

  expect(inspect().authorized).toBe(false);
  expect(operations).toEqual(['enter']);
});

test('retains the window during waits and closes the original window once', async () => {
  const { restore, operations } = fixture('codex');
  const worker = restore();

  await worker.observe(ID, { wait: 'pr' });
  await restore().observe(ID, { wait: 'deployment' });
  await restore().observe(ID, { close: 'completed' });
  await restore().observe(ID, { close: 'completed' });

  expect(operations).toEqual(['close']);
});

test.each([
  ['race', 'owner_mismatch'],
  ['other', 'owner_mismatch'],
  ['unreadable', 'claim_read_failed'],
  ['closed', 'claim_status_changed'],
  ['ok', null]
])(
  'requires an atomic claim and exact readback for %s',
  async (state, reason) => {
    const effects = /** @type {string[][]} */ ([]);
    const run = async (/** @type {string[]} */ args) => {
      effects.push(args);
      return { code: 0, stderr: '', stdout: '' };
    };
    const read = async () => {
      if (state === 'unreadable') {
        throw new Error('unavailable');
      }
      const other = state === 'other' || (effects.length && state === 'race');
      const assignee = other ? 'other' : effects.length ? 'worker-id' : '';
      return {
        ok: true,
        data: {
          id: BEAD,
          status:
            state === 'closed' ? 'closed' : assignee ? 'in_progress' : 'open',
          assignee
        }
      };
    };
    const bd = createBdMetadata({
      run,
      runJson: /** @type {any} */ (read),
      requireCapability: async () => ({ ok: true })
    });

    const claimed = await bd.ensureWorkerClaim(BEAD, 'worker-id');

    expect(claimed).toEqual(
      reason ? { claimed: false, reason } : { claimed: true }
    );
    expect(effects).toHaveLength(['race', 'ok'].includes(state) ? 1 : 0);
    if (effects.length) {
      expect(effects[0]).toContain('--claim');
    }
  }
);

test('fences legacy delivery, reconciles a lost cutover acknowledgement and suppresses fallback after restart', async () => {
  const feed = createHistoryFeed({ workspace_root: ROOT });
  const send = vi.fn();
  const open = () =>
    createNoticeOwner({
      workspace_root: ROOT,
      feed,
      notifier: /** @type {any} */ ({ needsHuman: send })
    });
  const owner = open();
  const status = /** @type {any} */ ({
    version: 1,
    ok: true,
    mode: 'legacy',
    epoch: 'one',
    cursor: 19,
    bridge_connected: true
  });
  const calls = /** @type {string[]} */ ([]);
  const hub = async (
    /** @type {string} */ operation,
    /** @type {any} */ data
  ) => {
    calls.push(operation);
    if (operation === 'cutover') {
      expect(owner.getCutover().continuity).toMatchObject(data);
      Object.assign(status, data, { mode: 'discord_only' });
      throw new Error('lost');
    }
    if (operation === 'rollback') {
      status.mode = 'frozen';
    }
    return status;
  };
  const relay = /** @type {any} */ ({
    version: 1,
    pid: 1,
    at: Date.now() / 1000,
    workspaces: []
  });
  const transition = deliveries.createDeliveryTransition({
    root_dir: ROOT,
    owner,
    hub,
    feed,
    relay: async () => relay
  });
  await transition.reconcile();
  expect(calls).not.toContain('cutover');
  relay.workspaces.push({
    root_dir: ROOT,
    epoch: 'one',
    mode: 'legacy',
    at: Date.now() / 1000
  });

  await transition.reconcile();
  const restored = open();
  await restored.notifier.needsHuman(/** @type {any} */ ({ bead_id: BEAD }));
  const key = feed.read().events[0].refs.notice_key;
  restored.handoffFailed(/** @type {string} */ (key));

  expect(restored.getCutover().continuity).toMatchObject({
    history_seq: 0,
    hub_seq: 19,
    state: 'active'
  });
  expect(send).not.toHaveBeenCalled();
  expect(
    deliveries.discordDelivery([
      {
        delivery_mode: 'discord_only',
        discord: 'sent',
        mention: 'failed',
        undelivered: true
      }
    ])
  ).toMatchObject({ state: 'failed' });
  expect(
    deliveries.discordDelivery([
      { delivery_mode: 'discord_only', discord: 'unknown', undelivered: true }
    ])
  ).toMatchObject({ state: 'unknown' });
  expect(
    deliveries.discordDelivery([
      {
        delivery_mode: 'discord_only',
        discord: 'sent',
        mention: 'sent',
        primary_mention: 'failed',
        fallback_channel_id: '123'
      }
    ])
  ).toMatchObject({ state: 'sent' });
  expect(restored.get(/** @type {string} */ (key))?.owner).toBe('bridge');
  expect(calls.filter((op) => op === 'cutover')).toHaveLength(1);
  await transition.freeze();
  expect(open().getCutover().continuity?.state).toBe('frozen');
  relay.workspaces = [
    {
      ...relay.workspaces[0],
      mode: 'frozen',
      workspace_id: status.workspace_id,
      history_seq: status.history_seq,
      hub_seq: status.hub_seq
    }
  ];
  await transition.prepare();
  expect(open().getCutover().continuity?.state).toBe('active');
  const store = createQueueStore();
  store.recordInteractiveSession(ROOT, {
    bead_id: BEAD,
    kind: 'resolve',
    provider: 'codex',
    pane_id: 'p1',
    tmux_session: 'inquiry',
    tmux_window: 'resolve',
    session_id: SID,
    launched_at: 5,
    state: 'live'
  });
  vi.stubEnv('DISCORD_USER_ID', '48');
  const data = {
    root_dir: ROOT,
    event_id: 'event',
    reply_id: '45',
    key: 'question',
    bead_id: BEAD,
    action_key: 'key',
    question_state: 'open',
    window_id: 'w',
    session_id: SID,
    generation: 74,
    user_id: '48',
    message_id: '47',
    thread_id: '46',
    text: 'yes'
  };
  const event = {
    ...data,
    id: 'event',
    worker: { root_dir: ROOT, bead_id: BEAD, action_key: 'key' },
    delivery_mode: 'discord_only',
    discord: 'sent',
    discord_id: '47',
    reply_user_id: data.user_id,
    reply_text_sha256: createHash('sha256').update(data.text).digest('hex'),
    reply_current: true,
    attempt_id: null,
    reply: 'unknown',
    answer: 'waiting'
  };
  const submitted = /** @type {string[]} */ ([]);
  const service = deliveries.createWorkerDelivery({
    root_dir: ROOT,
    owner: open(),
    store,
    feed,
    hub: async (op, input) => {
      if (op === 'delivery-status') {
        return { ...status, ok: true, events: [event] };
      }
      if (op === 'get') {
        return { ok: true, event };
      }
      if (op === 'inspect') {
        return {
          ok: true,
          control: 'steerable',
          agent: 'codex',
          pane_id: 'p1',
          session_id: SID,
          generation: 74,
          question_id: 'question',
          socket: 'socket',
          terminal: 'term'
        };
      }
      if (op === 'find') {
        return { ok: true, window_id: 'w' };
      }
      if (op === 'capabilities') {
        return { ok: true, release: 'one' };
      }
      if (op === 'owner-answer') {
        submitted.push(input.call_id);
        return { accepted: true };
      }
      throw new Error('unexpected operation');
    }
  });
  service.connect(async () => ({ ok: false }));

  expect((await service.reply({ ...data, user_id: '999' }))?.accepted).toBe(
    false
  );
  expect((await service.reply({ ...data, generation: 73 }))?.accepted).toBe(
    false
  );
  for (const patch of [
    { reply_current: false },
    { reply_user_id: '49' },
    { reply_text_sha256: undefined },
    { reply_text_sha256: createHash('sha256').update('yes ').digest('hex') },
    { action_key: 'different' },
    { attempt_id: 'different' }
  ]) {
    const before = { ...event };
    Object.assign(event, patch);
    expect((await service.reply(data))?.accepted).toBe(false);
    Object.assign(event, before);
  }
  expect((await service.reply(data))?.accepted).toBe(true);
  expect((await service.reply(data))?.accepted).toBe(true);
  expect(submitted).toEqual(['question']);
});

test('rechecks the hub cursor after a rejected prepare without changing the worker history boundary', async () => {
  const feed = createHistoryFeed({ workspace_root: ROOT });
  const owner = createNoticeOwner({
    workspace_root: ROOT,
    feed,
    notifier: /** @type {any} */ ({})
  });
  const status = /** @type {any} */ ({
    version: 1,
    ok: true,
    mode: 'legacy',
    epoch: 'stable',
    cursor: 15,
    bridge_connected: true
  });
  const sequence = /** @type {number[]} */ ([]);
  const transition = deliveries.createDeliveryTransition({
    root_dir: ROOT,
    owner,
    feed,
    relay: async () => ({
      version: 1,
      pid: 5,
      at: Date.now() / 1000,
      workspaces: [
        {
          root_dir: ROOT,
          mode: 'legacy',
          epoch: 'stable',
          at: Date.now() / 1000
        }
      ]
    }),
    hub: async (op, data) => {
      if (op === 'cutover') {
        sequence.push(data.hub_seq);
        if (status.cursor === 15) {
          status.cursor = 17;
          return { ok: false };
        }
        Object.assign(status, data, { mode: 'discord_only' });
      }
      return { ...status };
    }
  });

  await transition.reconcile();
  feed.record({ kind: 'waiting', bead_id: BEAD, source_event_id: 'new' });
  await transition.reconcile();

  expect(sequence).toEqual([15, 17]);
  expect(owner.getCutover().continuity).toMatchObject({
    history_seq: 0,
    hub_seq: 17,
    state: 'active'
  });
});
