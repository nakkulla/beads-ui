import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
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
import { specAuthoringEvidence } from './spec-authoring.js';
import { beadTimelinePath } from './state-paths.js';
import { humanResumeOf } from './wait-judgment.js';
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
 * @param {string} [root_dir]
 */
function fixture(agent, human = false, root_dir = ROOT) {
  const store = createQueueStore();
  const dir = hubAttemptDirectory(root_dir, ID);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const control = {
    version: 1,
    agent,
    session_id: SID,
    worktree: root_dir + '/work',
    bead_id: BEAD,
    root_dir,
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
  store.appendAttempt(root_dir, {
    expected_revision: store.snapshot(root_dir).revision,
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
    reloaded.load(root_dir);
    return sessions.createWorkerSession({
      root_dir,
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

/**
 * A conversation whose resumes the hub answers from a script. Each entry is
 * one reply; `lost` drops it, and an exhausted script completes.
 *
 * @param {('refused'|'completed'|'lost')[]} script
 * @param {Partial<Parameters<typeof sessions.createWorkerSession>[0]>} [seams]
 */
function resuming(script, seams = {}) {
  const base = fixture('claude', true);
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  onTestFinished(() => now.mockRestore());
  const requests = /** @type {string[]} */ ([]);
  const texts = /** @type {string[]} */ ([]);
  /** @type {any} */
  let settled = null;
  const worker = () =>
    sessions.createWorkerSession({
      root_dir: ROOT,
      store: base.store,
      quiescent: () => true,
      authorize: async () => true,
      ...seams,
      async hub(op, body) {
        if (op === 'status') {
          return {
            ok: true,
            request_id: body.request_id,
            operation: base.inspect().request.operation,
            ...(settled || { outcome: 'unknown', reason: 'reconcile_request' })
          };
        }
        const reply = await base.hub(op, body);
        if (op !== 'resume') {
          return reply;
        }
        requests.push(body.request_id);
        texts.push(base.inspect().request.text);
        const outcome = script.shift() || 'completed';
        if (outcome === 'lost') {
          throw new Error('lost');
        }
        return {
          ...reply,
          outcome,
          ...(outcome === 'refused' ? { reason: 'target_changed' } : {})
        };
      }
    });
  return {
    ...base,
    worker,
    requests,
    texts,
    // A new instance each time: the retry budget belongs to the record.
    /** @param {any} input */
    observe: (input) => worker().observe(ID, input),
    /** @param {number} ms */
    wait: (ms) => now.mockReturnValue(Date.now() + ms),
    /** @param {'refused'|'completed'} outcome */
    settle(outcome) {
      settled = { outcome, reason: outcome === 'refused' ? 'x' : null };
    }
  };
}

test('sends a refused handoff again as a new request after the interval', async () => {
  const w = resuming(['refused']);
  await w.observe({ enter: 'parked' });

  await w.observe({ handoff: 'result' });
  expect(w.inspect()).toMatchObject({ phase: 'conversation', slot: null });
  w.wait(29_999);
  await w.observe({ handoff: 'result' });
  expect(w.requests).toHaveLength(1);
  w.wait(1);
  await w.observe({ handoff: 'result' });

  expect(w.inspect().phase).toBe('work');
  expect(new Set(w.requests).size).toBe(2);
  w.wait(60_000);
  await w.observe({ enter: 'parked' });
  await w.observe({ handoff: 'result' });
  expect(w.requests).toHaveLength(2);
});

test('repeats a refused recovery without the caller naming it again', async () => {
  const w = resuming(['refused']);
  await w.observe({ wait: 'prerequisite' });
  await w.observe({
    handoff: 'prerequisite:t1',
    text: 'read the prerequisite result'
  });

  w.wait(30_000);
  await w.observe({});

  expect(w.requests).toHaveLength(2);
  expect(w.texts[1]).toBe('read the prerequisite result');
  expect(w.inspect()).toMatchObject({ phase: 'work', wait: null });
});

test('stops after three refusals until a person hands the work back', async () => {
  const w = resuming(['refused', 'refused', 'refused']);
  await w.observe({ enter: 'parked' });

  for (let i = 0; i < 6; i++) {
    await w.observe({ handoff: 'result' });
    w.wait(30_000);
  }
  expect(w.requests).toHaveLength(3);
  expect(w.inspect().phase).toBe('conversation');
  expect(w.store.snapshot(ROOT).attempts[ID].continuity).toMatchObject({
    reason: 'resume_refused',
    refusal: 'target_changed'
  });
  await w.observe({ handoff: 'button:t1:1' });

  expect(w.requests).toHaveLength(4);
  expect(w.inspect()).toMatchObject({ phase: 'work', reason: null });
});

test('counts a pressed hand-back afresh and leaves the earlier handoff to it', async () => {
  const w = resuming(Array(9).fill('refused'));
  await w.observe({ enter: 'parked' });
  await w.observe({ handoff: 'result' });

  await w.observe({ handoff: 'button:t1:1' });
  expect(w.requests).toHaveLength(2);
  await w.observe({ handoff: 'result' });
  expect(w.requests).toHaveLength(2);
  for (let i = 0; i < 5; i++) {
    w.wait(30_000);
    await w.observe({ handoff: 'result' });
  }
  expect(w.requests).toHaveLength(4);
  await w.observe({ handoff: 'button:t1:1' });

  expect(w.requests).toHaveLength(5);
  expect(w.inspect()).toMatchObject({ phase: 'conversation', request: null });
});

test.each(['turn', 'question', 'pause', 'hold'])(
  'drops the remaining retries after a new %s',
  async (event) => {
    const w = resuming(['refused', 'refused']);
    await w.observe({ enter: 'parked' });
    await w.observe({ handoff: 'recovery:7' });
    if (event === 'turn') {
      w.current.turn = 't2';
    } else if (event === 'question') {
      w.current.question_id = 'q1';
      await w.observe({});
      w.current.question_id = null;
    } else if (event === 'pause') {
      await w.observe({ pause: true });
      await w.observe({ resume: true });
    } else {
      await w.observe({ disposition: 'hold' });
      await w.observe({ disposition: undefined });
    }

    w.wait(30_000);
    await w.observe({ handoff: 'recovery:7' });

    expect(w.requests).toHaveLength(1);
    expect(w.inspect().reason).toBeNull();
  }
);

test('ends the answer wait of a refused handoff so a person can hand it back', async () => {
  const w = resuming(Array(3).fill('refused'));
  await w.observe({ enter: 'parked' });
  writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', {
    ...w.inspect(),
    disposition: 'awaiting_answer'
  });
  await w.observe({ handoff: 'result' });
  w.wait(30_000);
  await w.observe({});
  w.wait(30_000);
  await w.observe({});
  await w.observe({});
  expect(w.inspect()).toMatchObject({
    reason: 'resume_refused',
    disposition: null
  });

  await w.observe({ handoff: 'button:t1:1' });

  expect(w.inspect().phase).toBe('work');
});

test('continues a handoff that an older record marked delivered after its refusal', async () => {
  const w = resuming(['lost', 'refused']);
  await w.observe({ enter: 'parked' });
  await w.observe({ handoff: 'result' });
  await w.observe({ handoff: 'result' });
  expect(w.requests).toHaveLength(1);
  w.settle('refused');
  await w.observe({ handoff: 'result' });
  const { resume_refusal, ...older } = w.inspect();
  expect(resume_refusal.count).toBe(1);
  writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', older);

  await w.observe({ handoff: 'result' });
  w.wait(29_999);
  await w.observe({ handoff: 'result' });
  expect(w.requests).toHaveLength(1);
  w.wait(1);
  await w.observe({ handoff: 'result' });
  expect(w.inspect().resume_refusal.count).toBe(2);
  w.wait(30_000);
  await w.observe({ handoff: 'result' });

  expect(w.requests).toHaveLength(3);
  expect(w.inspect().phase).toBe('work');
});

test.each(['claude', 'codex', 'agy'])(
  'hold-reentry keeps the %s owner and asks once after an explicit click',
  async (agent) => {
    for (const human of [true, false]) {
      const { restore, operations, current, inspect, draft } = fixture(
        agent,
        human
      );
      const worker = restore();
      await worker.observe(ID, { enter: 'parked' });
      current.turn = 'hold';
      await worker.observe(ID, { disposition: 'hold' });
      const expected = inspect();

      await restore().observe(ID);
      await restore().observe(ID, { handoff: 'button:hold' });
      draft(true);
      await worker.observe(ID, { reenter: true, expected });
      draft(false);
      expect(operations).toEqual(['enter']);
      await Promise.all(
        [1, 2].map(() => worker.observe(ID, { reenter: true, expected }))
      );
      await restore().observe(ID, { reenter: true, expected });

      expect(operations).toEqual(['enter', 'enter']);
      expect(inspect()).toMatchObject({
        slot: null,
        active: true,
        phase: 'conversation',
        disposition: 'awaiting_answer',
        session_id: SID,
        owner: [42, 77],
        pane: 'pane',
        window_id: 'window',
        round: 2,
        authorized: false
      });
    }
  }
);

test.each(['window_id', 'owner', 'generation'])(
  'hold-reentry verifies the original %s after a control record replacement',
  async (field) => {
    const { restore, operations, current, inspect } = fixture('codex');
    await restore().observe(ID, { enter: 'parked' });
    await restore().observe(ID, { disposition: 'hold' });
    const control = inspect();
    current[field] =
      field === 'owner' ? [55, 99] : field === 'generation' ? 75 : 'other';
    control[field] = current[field];
    writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', control);

    const outcome = await restore().observe(ID, { handoff: 'new-result' });

    expect(outcome.ok).toBe(false);
    expect(operations).toEqual(['enter']);
    expect(inspect().reason).toBe('observe_only');
  }
);

test('hold-reentry preserves an earlier local answer and an open question across a click', async () => {
  const { restore, operations, current, inspect } = fixture('codex');
  const worker = restore();
  await worker.observe(ID, { enter: 'parked' });
  await worker.observe(ID, { disposition: 'hold' });
  const expected = inspect();

  current.cursor++;
  current.turn = 'local';
  await worker.observe(ID, { reenter: true, expected });
  await worker.observe(ID, { reenter: true, expected: inspect() });
  expect(operations).toEqual(['enter']);
  Object.assign(current, {
    question_id: 'q2',
    fingerprint: 'new',
    dialog: 'ordinary'
  });
  await worker.observe(ID);
  const question = inspect();
  await restore().observe(ID, { reenter: true, expected: question });

  expect(inspect().question_id).toBe('q2');
  expect(operations).toEqual(['enter', 'enter']);
  expect(inspect().round).toBe(question.round);
});

test('hold-reentry reconciles an interrupted enter by request id after restart', async () => {
  const { store, hub, restore, inspect, operations } = fixture('codex');
  const worker = restore();
  await worker.observe(ID, { enter: 'parked' });
  await worker.observe(ID, { disposition: 'hold' });
  const expected = inspect();
  const lost = sessions.createWorkerSession({
    root_dir: ROOT,
    store,
    quiescent: () => true,
    authorize: async () => true,
    async hub(op, body) {
      const reply = await hub(op, body);
      if (op === 'enter') {
        throw new Error('lost');
      }
      return reply;
    }
  });

  await lost.observe(ID, { reenter: true, expected });
  expect(inspect().request?.operation).toBe('enter');
  const request = inspect().request.request_id;
  await restore().observe(ID);
  await restore().observe(ID, { reenter: true, expected });

  expect(inspect().last_request.request_id).toBe(request);
  expect(operations).toEqual(['enter', 'enter']);
});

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

/** A tool permission dialog as the hub reports it: the blocked call's id. */
const PERMISSION_DIALOG = {
  question_id: 'toolu_blocked',
  question_state: 'open',
  event_id: 'permission-event',
  fingerprint: 'permission-fp',
  choices: ['Yes', 'No'],
  dialog: 'permission'
};
const NO_DIALOG = {
  question_id: null,
  question_state: null,
  event_id: null,
  fingerprint: null,
  choices: [],
  dialog: 'none'
};

test.each(['claude', 'codex', 'agy'])(
  'keeps %s work authority while a permission dialog opens and closes',
  async (agent) => {
    const { restore, current, operations, inspect } = fixture(agent);
    const working = {
      phase: 'work',
      authorized: true,
      owner_verified: true,
      slot: ID,
      decision_ref: ID,
      round: 0,
      question_id: null
    };
    Object.assign(current, PERMISSION_DIALOG);

    await restore().observe(ID);
    const open = inspect();
    Object.assign(current, NO_DIALOG, { state: 'running', cursor: 81 });
    await restore().observe(ID);

    expect(open).toMatchObject({
      ...working,
      // An idle row would let the scheduler settle the unfinished turn.
      state: 'running',
      commands_stopped: false
    });
    expect(inspect()).toMatchObject(working);
    expect(operations).toEqual([]);
  }
);

test('stops for a user question that follows a permission dialog', async () => {
  const { restore, current, operations, inspect } = fixture('claude');
  const worker = restore();
  Object.assign(current, PERMISSION_DIALOG);
  await worker.observe(ID);

  Object.assign(current, PERMISSION_DIALOG, {
    question_id: 'toolu_question',
    dialog: 'ordinary'
  });
  await worker.observe(ID);

  expect(operations).toEqual(['enter']);
  expect(inspect()).toMatchObject({
    phase: 'conversation',
    question_id: 'toolu_question',
    authorized: false,
    round: 1
  });
});

test('confirms a pause after the permission dialog closes and resumes the work', async () => {
  const { restore, current, operations, inspect } = fixture('claude');
  const worker = restore();
  Object.assign(current, PERMISSION_DIALOG);

  await worker.observe(ID, { pause: true });
  const waiting = inspect();
  Object.assign(current, NO_DIALOG, { cursor: 81 });
  await worker.observe(ID);
  const paused = inspect();
  await worker.observe(ID, { resume: true });

  expect(waiting).toMatchObject({ phase: 'pausing', authorized: false });
  expect(paused.phase).toBe('paused');
  expect(operations).toEqual(['pause', 'resume']);
  expect(inspect()).toMatchObject({ phase: 'work', authorized: true });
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

/**
 * A question of a paused window with a Telegram answer the hub reserved for
 * it. The hub model follows the deployed one: it reads the window, then asks
 * for the receipt of an undecided answer, and a failure to ask changes nothing
 * about what it read. It types only an answer it knows as accepted, and only
 * into a conversation. `wait` is a stop the question interrupted.
 *
 * @param {{ phase?: 'paused'|'pausing'|'conversation', agent?: string, wait?: string }} [options]
 */
async function telegramAnswer({
  phase = 'paused',
  agent = 'claude',
  wait
} = {}) {
  const base = fixture(agent);
  const { store, current, inspect, operations } = base;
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
  // Only a Discord answer is bound to this person.
  vi.stubEnv('DISCORD_USER_ID', '48');
  const data = /** @type {any} */ ({
    root_dir: ROOT,
    channel: 'telegram',
    receipt: 'callback-7',
    text: 'yes',
    event_id: 'a'.repeat(64),
    action_key: 'action',
    key: 'question',
    bead_id: BEAD,
    attempt_id: ID,
    window_id: current.window_id,
    session_id: SID,
    generation: current.generation,
    question_state: 'open'
  });
  const { event_id, receipt } = data;
  const reserved = {
    id: event_id,
    kind: 'question',
    key: data.key,
    delivery_mode: 'discord_only',
    answer: 'waiting',
    discord: 'pending',
    discord_id: null,
    window_id: data.window_id,
    session_id: SID,
    generation: data.generation,
    question_state: 'open',
    reply: 'unknown',
    reply_channel: 'telegram',
    reply_receipt: receipt,
    reply_text_sha256: createHash('sha256').update(data.text).digest('hex')
  };
  /** The event as `worker delivery-status` lists it. */
  const event = /** @type {any} */ ({
    ...reserved,
    action_key: data.action_key,
    attempt_id: ID,
    bead_id: BEAD,
    reply_id: null,
    reply_user_id: null,
    reply_current: true
  });
  /** The same event in the hub's own journal. */
  const journal = /** @type {any} */ ({
    ...reserved,
    worker_fingerprint: 'fp',
    source: { continuity: true, agent },
    worker: {
      root_dir: ROOT,
      attempt_id: ID,
      bead_id: BEAD,
      action_key: data.action_key
    }
  });
  const status = { root_dir: ROOT, event_id, channel: 'telegram', receipt };
  /** What the hub was told each time it asked for this receipt. */
  const told = /** @type {any[]} */ ([]);
  const requested = /** @type {string[]} */ ([]);
  /** What the hub cannot reach right now. */
  const down = { window: false, receipt: false, journal: false };
  /** @param {Record<string, any>} patch */
  function reserve(patch) {
    Object.assign(event, patch);
    Object.assign(journal, patch);
  }
  /** @param {any} reply */
  function settle(reply) {
    if (event.reply === 'unknown' && typeof reply?.accepted === 'boolean') {
      reserve(
        reply.accepted
          ? { reply: 'accepted', answer: 'answered' }
          : { reply: 'refused' }
      );
    }
  }
  /** @type {import('./worker-session.js').WorkerHub} */
  const adapter = async (op, input) => {
    if (op === 'delivery-status') {
      if (down.journal) {
        throw new Error('hub is busy');
      }
      return { ...boundary, mode: 'discord_only', ok: true, events: [event] };
    }
    if (op === 'get') {
      return { ok: true, event: journal };
    }
    if (['observe', 'status'].includes(op)) {
      if (down.window) {
        return { ok: true, outcome: 'unknown', reason: 'unreadable_or_busy' };
      }
      const read = await base.hub(op, input);
      if (event.reply === 'unknown' && !down.receipt) {
        const reply = service.replyStatus(status);
        told.push(reply);
        settle(reply);
      }
      return read;
    }
    if (op === 'answer') {
      const { request, phase: at } = inspect();
      requested.push(request.evidence_ref);
      if (
        at !== 'conversation' ||
        event.reply !== 'accepted' ||
        current.question_state !== 'open' ||
        request.evidence_ref !== 'telegram:' + receipt ||
        request.source !== 'user'
      ) {
        return {
          ok: true,
          operation: op,
          request_id: input.request_id,
          outcome: 'refused',
          reason: 'conflict'
        };
      }
    }
    return base.hub(op, input);
  };
  function start() {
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
      authorize: async () => true,
      reservation: service.reservation
    });
    service.connect(worker.observe);
    return { service, worker };
  }
  let { service, worker } = start();
  if (wait) {
    await worker.observe(ID, { wait, linked: [] });
    current.turn = 'asked';
  }
  Object.assign(current, {
    question_id: data.key,
    event_id,
    choices: ['yes', 'no'],
    fingerprint: 'fp',
    dialog: 'ordinary',
    question_state: 'open'
  });
  reserve({ reply: 'none' });
  await worker.observe(ID);
  if (phase !== 'conversation') {
    down.window = phase === 'pausing';
    await worker.observe(ID, { pause: true });
    down.window = false;
  }
  reserve({ reply: 'unknown' });
  journal.turn = current.turn;
  expect(inspect().phase).toBe(phase);
  return {
    ...base,
    data,
    event,
    journal,
    told,
    down,
    reserve,
    /** The evidence of every answer the Worker asked the hub to send. */
    requested,
    boot() {
      ({ service, worker } = start());
    },
    /** Answers sent into the window. */
    answers: () => operations.filter((op) => op === 'answer'),
    /** @param {any} [patch] */
    send: (patch) => service.reply({ ...data, ...patch }),
    /** The hub's own handling of the reply to its request. */
    async post() {
      const reply = await service.reply(data);
      settle(reply);
      return reply;
    },
    status: () => service.replyStatus(status),
    /** @param {any} [input] */
    observe: (input) => worker.observe(ID, input),
    /** The dialog is gone from the screen. */
    endQuestion() {
      Object.assign(current, NO_DIALOG);
    },
    /** @param {Record<string, any>} row */
    rewrite(row) {
      writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', row);
    }
  };
}

test.each([
  ['the hub reads the reply', 'paused'],
  ['the pause is still being confirmed', 'pausing'],
  ['the reply is lost', 'paused'],
  ['the server stops before it writes the receipt', 'paused'],
  ['the window cannot be read until it resumes and the reply is lost', 'paused']
])(
  'stores a Telegram answer while paused and delivers it once after resume (%s)',
  async (how, phase) => {
    const s = await telegramAnswer({
      phase: /** @type {'paused'|'pausing'} */ (phase)
    });
    const confirmed = {
      event_id: s.data.event_id,
      channel: 'telegram',
      receipt: 'callback-7',
      accepted: true
    };
    s.down.window = how.startsWith('the window');

    const reply = await (how === 'the hub reads the reply'
      ? s.post()
      : s.send());
    const stored = s.inspect();
    const before = [...s.requested];
    s.down.window = false;
    if (how.startsWith('the server')) {
      const dir = path.join(
        path.dirname(path.dirname(hubAttemptDirectory(ROOT, ID))),
        'worker-replies'
      );
      const [file] = fs.readdirSync(dir).map((name) => path.join(dir, name));
      const { binding } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { event_id, channel, receipt } = confirmed;
      fs.writeFileSync(
        file,
        JSON.stringify({ event_id, channel, receipt, attempt_id: ID, binding })
      );
    }
    s.boot();
    await s.observe({ resume: true });
    await s.observe();
    await s.observe();

    expect(reply).toEqual(
      how.startsWith('the window')
        ? {
            event_id: s.data.event_id,
            channel: 'telegram',
            receipt: 'callback-7'
          }
        : confirmed
    );
    expect((stored.decision || stored.queued_decision).choice).toBe('yes');
    expect(before).toEqual([]);
    expect(s.answers()).toHaveLength(1);
    expect(s.inspect().last_request).toMatchObject({
      operation: 'answer',
      outcome: 'completed',
      evidence_ref: 'telegram:callback-7',
      source: 'user',
      choice: 'yes',
      round: 1,
      question_id: 'question',
      fingerprint: 'fp'
    });
    // The hub asked while the answer was being stored and was told nothing yet.
    expect(s.told.find((told) => told !== null)?.accepted).toBeUndefined();
    expect(s.status()).toEqual(confirmed);
    expect(await s.send()).toEqual(confirmed);
    // The Worker asks once, for an answer the hub already knows as accepted.
    expect(s.requested).toEqual(['telegram:callback-7']);
  }
);

test.each([
  ['the hub cannot ask for the receipt', { receipt: true }],
  ['the hub journal cannot be read', { journal: true }]
])(
  'keeps a Telegram answer until its reservation is confirmed when %s',
  async (_label, down) => {
    const s = await telegramAnswer();
    await s.send();
    Object.assign(s.down, down);

    await s.observe({ resume: true });
    await s.observe();
    const held = s.inspect().decision?.choice;
    const early = [...s.requested];
    Object.assign(s.down, { receipt: false, journal: false });
    await s.observe();
    await s.observe();

    expect(held).toBe('yes');
    expect(early).toEqual([]);
    expect(s.requested).toEqual(['telegram:callback-7']);
    expect(s.inspect().last_request).toMatchObject({
      operation: 'answer',
      outcome: 'completed'
    });
  }
);

test.each([
  ['was refused', { reply: 'refused' }],
  ['was superseded', { reply: 'superseded', answer: 'superseded' }],
  [
    'went to another answer',
    { reply_channel: 'discord', reply_receipt: '45', reply: 'accepted' }
  ]
])(
  'drops a Telegram answer whose reservation %s and says so',
  async (_label, ended) => {
    const s = await telegramAnswer();
    await s.send();
    const before = s.status()?.accepted;
    s.reserve(ended);

    await s.observe({ resume: true });
    await s.observe();

    expect(before).toBe(true);
    expect(s.requested).toEqual([]);
    expect(s.inspect()).toMatchObject({
      decision: null,
      question_id: 'question'
    });
    expect(s.status()).toEqual({
      event_id: s.data.event_id,
      channel: 'telegram',
      receipt: 'callback-7',
      accepted: false
    });
  }
);

test('delivers a Telegram answer to a question that interrupted a stop and returns to that stop', async () => {
  const s = await telegramAnswer({ wait: 'authority' });
  const { stop_id } = s.inspect();
  const reply = await s.post();

  await s.observe({ resume: true, person: true });
  await s.observe();
  const during = s.inspect();
  s.endQuestion();
  await s.observe();
  const attempt = createQueueStore().load(ROOT).attempts[ID];

  expect(reply?.accepted).toBe(true);
  expect(s.answers()).toHaveLength(1);
  expect(during).toMatchObject({ phase: 'conversation', wait: 'authority' });
  expect(attempt.continuity).toEqual({
    phase: 'waiting',
    slot: false,
    reason: 'authority',
    wait: 'authority',
    stop_id
  });
  expect(humanResumeOf(attempt)).toMatchObject({
    reason: 'authority',
    window: 'open',
    stop_id
  });
});

test('returns to the stop when its question ended during the pause', async () => {
  const s = await telegramAnswer({ wait: 'authority' });
  s.endQuestion();

  await s.observe({ resume: true });

  expect(s.requested).toEqual([]);
  expect(s.inspect()).toMatchObject({ phase: 'waiting', wait: 'authority' });
});

test.each(['while it is stored', 'after it was stored'])(
  'never sends a Telegram answer as a late one when the Codex question closes %s',
  async (when) => {
    const s = await telegramAnswer({ agent: 'codex' });
    const closed = { question_state: 'closed_unanswered', dialog: 'none' };
    if (when === 'while it is stored') {
      Object.assign(s.current, closed);
    }

    const reply = await s.post();
    Object.assign(s.current, closed);
    await s.observe({ resume: true });
    await s.observe();

    expect(reply?.accepted).toBe(when === 'after it was stored');
    expect(s.inspect().decision ?? null).toBeNull();
    expect(s.requested).toEqual([]);
  }
);

test.each(['before it is stored', 'after it was stored'])(
  'never sends a Telegram answer to another round of the question asked %s',
  async (when) => {
    const s = await telegramAnswer();
    const row = s.inspect();
    const later = { ...row, round: row.round + 1 };
    const { event_id, receipt, text: choice } = s.data;
    let stored = null;
    if (when === 'before it is stored') {
      s.rewrite(later);
      stored = await s.observe({
        decision: {
          channel: 'telegram',
          receipt,
          event_id,
          choice,
          question_id: 'question',
          question_state: 'open',
          round: row.round,
          fingerprint: 'fp',
          evidence_ref: 'telegram:' + receipt
        }
      });
    } else {
      await s.post();
      const { decision } = s.inspect();
      s.rewrite({ ...later, decision });
    }

    await s.observe({ resume: true });
    await s.observe();

    expect(stored?.reason ?? 'question_changed').toBe('question_changed');
    expect(s.inspect().decision ?? null).toBeNull();
    expect(s.requested).toEqual([]);
  }
);

test.each([
  ['another generation of the window', { generation: 72 }, {}, {}],
  ['a choice the question does not offer', { text: 'maybe' }, {}, {}],
  [
    'a question that already closed',
    { question_state: 'closed_unanswered' },
    {},
    {}
  ],
  ['a receipt the hub did not reserve', { receipt: 'callback-8' }, {}, {}],
  [
    'another receipt in the reservation',
    {},
    { reply_receipt: 'callback-8' },
    {}
  ],
  [
    'another text in the reservation',
    {},
    { reply_text_sha256: 'b'.repeat(64) },
    {}
  ],
  ['a reservation that ended', {}, { reply_current: false }, {}],
  ['a reservation Discord holds', {}, { reply_channel: 'discord' }, {}],
  ['a reservation already settled', {}, { reply: 'accepted' }, {}],
  ['a later turn', {}, {}, { turn: 't2' }],
  ['a stored decision', {}, {}, { decision: { evidence_ref: 'x:1' } }],
  [
    'a decision being checked',
    {},
    {},
    { queued_decision: { evidence_ref: 'x:1' } }
  ],
  ['an answer already sent', {}, {}, { answered: 'question' }],
  ['a window being taken down', {}, {}, { close_reason: 'removed' }],
  ['work that is not paused', {}, {}, { phase: 'conversation', paused: false }]
])(
  'refuses a Telegram answer with %s and still takes the right one',
  async (_label, sent, reservation, control) => {
    const s = await telegramAnswer();
    const row = s.inspect();
    const event = { ...s.event };
    const journal = { ...s.journal };
    if ('text' in sent) {
      reservation = {
        reply_text_sha256: createHash('sha256')
          .update(String(sent.text))
          .digest('hex')
      };
    }
    Object.assign(s.event, reservation);
    Object.assign(s.journal, reservation);
    s.rewrite({ ...row, ...control });

    const refused = await s.send(sent);
    const answers = s.answers().length;
    s.rewrite(row);
    Object.assign(s.event, event);
    Object.assign(s.journal, journal);
    const accepted = await s.send();

    expect(refused).toEqual({
      event_id: s.data.event_id,
      channel: 'telegram',
      receipt: 'callback-7',
      ...('receipt' in sent ? sent : {}),
      accepted: false
    });
    expect(answers).toBe(0);
    expect(accepted?.accepted).toBe(true);
  }
);

test('refuses a Telegram answer that reaches a window resumed meanwhile', async () => {
  const s = await telegramAnswer();
  const resumed = s.observe({ resume: true });

  const reply = await s.send();
  await resumed;

  expect(reply?.accepted).toBe(false);
  expect(s.inspect().decision ?? null).toBeNull();
  expect(s.answers()).toEqual([]);
});

test('refuses a Discord reply to the question Telegram answered first', async () => {
  const s = await telegramAnswer();
  await s.post();
  const reserved = {
    reply: 'unknown',
    reply_channel: 'discord',
    reply_id: '45',
    reply_receipt: '45',
    reply_user_id: '48',
    discord: 'sent',
    discord_id: '47',
    thread_id: '46'
  };
  Object.assign(s.event, reserved);
  Object.assign(s.journal, reserved);

  const reply = await s.send({
    channel: undefined,
    receipt: undefined,
    reply_id: '45',
    user_id: '48',
    message_id: '47',
    thread_id: '46'
  });

  expect(reply).toEqual({
    event_id: s.data.event_id,
    reply_id: '45',
    accepted: false
  });
  expect(s.inspect().decision.evidence_ref).toBe('telegram:callback-7');
});

test('knows nothing of a Telegram receipt it never got', async () => {
  const s = await telegramAnswer();

  expect(s.status()).toBeNull();
});

test('keeps an accepted Telegram answer accepted when its question ends unanswered', async () => {
  const s = await telegramAnswer();
  await s.post();
  s.endQuestion();

  await s.observe({ resume: true });

  expect(s.requested).toEqual([]);
  expect(s.status()?.accepted).toBe(true);
});

test.each(['a turn under way when the close was reserved', 'a later turn'])(
  'does not interrupt a person turn after completion (%s)',
  async (when) => {
    const { store, restore, current, inspect, operations } = fixture('claude');
    const worker = restore();
    await worker.observe(ID, { wait: 'pr' });
    store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: { status: 'done', finished_at: 2000 }
    });
    Object.assign(current, { state: 'running', turn: 'person', cursor: 90 });
    if (when === 'a later turn') {
      // What a close the hub refused leaves behind, as measured.
      writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', {
        ...inspect(),
        phase: 'closing',
        close_reason: 'completed',
        paused: true,
        request: null,
        refused: {
          operation: 'close',
          turn: 't1',
          cursor: 80,
          reason: 'target_changed'
        },
        reason: 'target_changed'
      });
      await restore().observe(ID);
    } else {
      await restore().observe(ID, { close: 'completed' });
    }
    await restore().observe(ID);

    expect(operations).toEqual([]);
    expect(inspect()).toMatchObject({
      active: true,
      phase: 'closing',
      close_reason: 'completed',
      slot: null
    });
  }
);

test('leaves a question a person was asked after completion alone', async () => {
  const { restore, current, inspect, operations } = fixture('claude');
  const worker = restore();
  await worker.observe(ID, { wait: 'pr' });
  Object.assign(current, {
    question_id: 'q',
    event_id: 'asked',
    fingerprint: 'fp',
    choices: ['yes'],
    dialog: 'ordinary',
    question_state: 'open',
    turn: 'person'
  });

  await worker.observe(ID, { close: 'completed' });
  await restore().observe(ID);

  expect(operations).toEqual([]);
  expect(inspect()).toMatchObject({
    phase: 'closing',
    reason: 'question_open'
  });
});

test.each([
  ['a withdrawal', { close: 'removed' }],
  ['a pause', { pause: true }]
])('interrupts a running turn for %s', async (_label, input) => {
  const { restore, current, inspect, operations } = fixture('claude');
  current.state = 'running';

  await restore().observe(ID, input);

  expect(operations).toEqual(['pause']);
  expect(inspect().phase).toBe('pausing');
});

test('parks a window that closed while its resume was being prepared, without sending it', async () => {
  const { restore, inspect, operations, authorize } = fixture('claude');
  const worker = restore();
  await worker.observe(ID, { enter: 'parked' });
  /** @type {Promise<unknown>[]} */
  const closes = [];
  authorize.mockImplementationOnce(async () => {
    closes.push(worker.observe(ID, { gone: 'paused' }));
    return true;
  });

  await worker.observe(ID, { handoff: 'result' });
  await Promise.all(closes);

  expect(operations).toEqual(['enter']);
  expect(inspect()).toMatchObject({
    active: true,
    phase: 'paused',
    paused: true,
    slot: null,
    authorized: false,
    request: null,
    pending_resume: null
  });
  expect(createQueueStore().load(ROOT).attempts[ID]).toMatchObject({
    status: 'paused',
    continuity: { phase: 'paused', slot: false }
  });
});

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

test('hold-reentry isolates the same issue across two registered roots during approval and slot recovery', async () => {
  const { registerHistory } = await import('./worker-hold-rollout.js');
  const dir = fs.mkdtempSync(
    path.join(String(process.env.XDG_STATE_HOME), 'private-')
  );
  const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
  const roots = ['first', 'second'].map((name) =>
    fs.realpathSync(fs.mkdtempSync(path.join(dir, name)))
  );
  const send = vi.fn();
  /** @type {Map<string,string>} */
  const threads = new Map();
  const publish = vi.fn();
  const { registered } = await registerHistory({
    dir,
    relay_dir,
    now: Date.now,
    active: async () => roots,
    verify: async () => true,
    approved: roots.map((root_dir) => ({
      root_dir,
      origin: 'https://example.invalid',
      identity: 'id'
    }))
  });

  for (const [index, { root_dir }] of registered.entries()) {
    const { store, hub, current, operations, inspect } = fixture(
      'codex',
      !!index,
      root_dir
    );
    const feed = createHistoryFeed({ workspace_root: root_dir });
    const owner = createNoticeOwner({
      workspace_root: root_dir,
      feed,
      notifier: /** @type {any} */ ({ needsHuman: send })
    });
    const state = /** @type {any} */ ({
      version: 1,
      ok: true,
      mode: 'legacy',
      epoch: 'one',
      bridge_connected: false,
      cursor: 0
    });
    const transition = deliveries.createDeliveryTransition({
      root_dir,
      owner,
      feed,
      relay: async () => ({
        version: 1,
        pid: 3,
        at: Date.now() / 1000,
        workspaces: [
          { root_dir, mode: 'legacy', epoch: 'one', at: Date.now() / 1000 }
        ]
      }),
      async hub(op, input) {
        if (op === 'cutover') {
          Object.assign(state, input, { mode: 'discord_only' });
        }
        return state;
      }
    });
    expect(await transition.reconcile()).toBe(false);
    state.bridge_connected = true;
    expect(await transition.reconcile()).toBe(true);
    const start = () =>
      deliveries.createWorkerDelivery({
        root_dir,
        owner,
        store,
        feed,
        async hub(operation, input) {
          if (operation === 'delivery-status') {
            return { ...state, events: [] };
          }
          if (operation === 'ingest') {
            for (const event of input.events) {
              const key = event.workspace + ':' + event.bead_id;
              if (!threads.has(key)) {
                threads.set(key, 'thread-' + threads.size);
              }
              publish(
                input.root_dir,
                threads.get(key),
                event.source_event_id,
                event.kind,
                !!event.human_action
              );
            }
            const last = input.events.at(-1);
            return {
              ok: true,
              version: 1,
              next_cursor: last.seq,
              source_event_id: last.source_event_id
            };
          }
          throw new Error('unknown hub operation');
        }
      });
    const receive = start();
    /** @param {string} kind */
    const progress = (kind) =>
      feed.record({
        bead_id: BEAD,
        attempt_id: ID,
        kind,
        source_event_id: kind + ':same'
      });
    progress('dispatched');
    await receive.refresh();
    const canRun = vi.fn(() => false);
    const worker = sessions.createWorkerSession({
      root_dir,
      store,
      hub,
      quiescent: () => true,
      canRun,
      authorize: async () => true
    });
    Object.assign(current, {
      question_id: 'approval',
      choices: ['yes'],
      fingerprint: 'f',
      event_id: 'question',
      dialog: 'ordinary'
    });
    await worker.observe(ID);
    await owner.notifier.needsHuman(/** @type {any} */ ({ bead_id: BEAD }));
    await receive.refresh();
    const before = inspect();
    const decision = {
      question_id: 'approval',
      round: before.round,
      fingerprint: 'f',
      choice: 'yes',
      evidence_ref: 'question:123'
    };
    await Promise.all([
      worker.observe(ID, { decision }),
      worker.observe(ID, { decision })
    ]);
    Object.assign(current, {
      question_id: null,
      dialog: 'none',
      turn: 'verified'
    });
    await worker.observe(ID, { handoff: 'verified' });
    expect(inspect().reason).toBe('slot_wait');
    progress('waiting');
    await start().refresh();
    canRun.mockReturnValue(true);
    state.bridge_connected = false;
    await worker.observe(ID);
    await worker.observe(ID, { handoff: 'verified' });
    progress('queue_resume');
    await start().refresh();
    await start().refresh();

    expect(operations).toEqual(['enter', 'answer', 'resume']);
    expect(inspect()).toMatchObject({
      phase: 'work',
      attempt_id: ID,
      session_id: SID,
      owner: before.owner,
      pane: before.pane,
      window_id: before.window_id,
      active: true
    });
    const history = feed.read();
    expect(history.loss).toBe(false);
    const sent = publish.mock.calls.filter(([root]) => root === root_dir);
    expect(sent.map(([, , id]) => id)).toEqual(
      history.events.map((event) => event.source_event_id)
    );
    expect(sent.map(([, , , kind]) => kind)).toEqual([
      'dispatched',
      'notice_request',
      'notice_owner',
      'waiting',
      'queue_resume'
    ]);
    expect(
      sent.filter(([, , , , mention]) => mention).map(([, , , kind]) => kind)
    ).toEqual(['notice_request']);
    expect(new Set(sent.map(([, thread]) => thread))).toEqual(
      new Set([threads.get(state.workspace_id + ':' + BEAD)])
    );
  }
  expect(send).not.toHaveBeenCalled();
  expect(new Set(threads.values()).size).toBe(2);
});

test('hold-reentry keeps a failed checkout unconfirmed and rechecks identity immediately before registration', async () => {
  const { registerHistory } = await import('./worker-hold-rollout.js');
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(String(process.env.XDG_STATE_HOME), 'private-'))
  );
  const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
  const approved = ['ok', 'missing', 'changed', 'hidden'].map((name) => ({
    root_dir: fs.mkdtempSync(path.join(dir, name)),
    origin: 'https://example.invalid',
    identity: name
  }));
  let reads = 0;
  const active = async () => {
    reads++;
    return [
      approved[0].root_dir,
      { unconfirmed: approved[1].root_dir },
      approved[2].root_dir
    ];
  };

  const result = await registerHistory({
    dir,
    relay_dir,
    approved,
    now: Date.now,
    active,
    verify: async (item) => reads === 1 || item.identity !== 'changed'
  });

  expect(result.excluded).toEqual([approved[3]]);
  expect(result.registered).toEqual([approved[0]]);
  const file = path.join(relay_dir, 'worker-history.json');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).workspaces).toHaveLength(1);
});

test('hold-reentry counts only still-registered roots on the final readback', async () => {
  const { confirmedRoots } = await import('./worker-hold-rollout.js');
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(String(process.env.XDG_STATE_HOME), 'private-'))
  );
  const items = ['first', 'second'].map((name) => ({
    root_dir: fs.mkdtempSync(path.join(dir, name)),
    origin: 'https://example.invalid',
    identity: name
  }));
  const results = Object.fromEntries(
    items.map(({ root_dir }) => [root_dir, { reason: null }])
  );
  const file = path.join(dir, 'worker-history.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, profile: 'dev', workspaces: [items[0]] }),
    { mode: 0o600 }
  );

  const partial = confirmedRoots(dir, items, results);
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, profile: 'dev', workspaces: [] })
  );
  const empty = confirmedRoots(dir, items, results);

  expect(partial).toBe(1);
  expect(empty).toBe(0);
});

test('hold-reentry leaves registration unreserved for a read-only relay directory', async () => {
  const { registerHistory } = await import('./worker-hold-rollout.js');
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(String(process.env.XDG_STATE_HOME), 'owner-'))
  );
  const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
  const options = {
    dir,
    relay_dir,
    now: Date.now,
    active: async () => [dir],
    verify: async () => true,
    approved: [
      { root_dir: dir, origin: 'https://example.invalid', identity: 'id' }
    ]
  };
  const access = fs.accessSync;
  const readonly = vi
    .spyOn(fs, 'accessSync')
    .mockImplementation((file, mode) => {
      if (file === relay_dir && mode === fs.constants.W_OK) {
        throw Object.assign(new Error('read-only relay'), { code: 'EACCES' });
      }
      access(file, mode);
    });

  await expect(registerHistory(options)).rejects.toMatchObject({
    code: 'EACCES'
  });
  readonly.mockRestore();

  expect(fs.existsSync(path.join(dir, 'registration.json'))).toBe(false);
  expect(fs.readdirSync(relay_dir)).toEqual([]);
  expect((await registerHistory(options)).registered).toEqual(options.approved);
});

test('hold-reentry registers only approved, still visible roots once and keeps the deadline on withdrawal', async () => {
  const { registerHistory } = await import('./worker-hold-rollout.js');
  const dir = fs.mkdtempSync(
    path.join(String(process.env.XDG_STATE_HOME), 'owner-')
  );
  const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
  const file = path.join(relay_dir, 'worker-history.json');
  const roots = ['one', 'two', 'hidden', 'new', 'gone'].map((name) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    return root;
  });
  const origin = 'https://example.invalid';
  const approved = [0, 1, 2, 4].map((i) => ({
    root_dir: roots[i],
    origin,
    identity: 'id'
  }));
  const options = {
    dir,
    relay_dir,
    approved,
    now: () => 1_000,
    active: async () => [...roots.slice(0, 2), roots[0], roots[3]],
    verify: async () => true
  };

  const result = await registerHistory(options);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
    version: 1,
    profile: 'dev',
    workspaces: roots.slice(0, 2).map((root_dir) => ({ root_dir, origin }))
  });
  fs.unlinkSync(file);
  const recovery = await registerHistory({ ...options, now: () => 10_000 });

  expect(result.deadline).toBe(121_000);
  expect(recovery.deadline).toBe(result.deadline);
  expect(recovery.registered).toEqual([]);
  expect(fs.existsSync(file)).toBe(false);
});

test.each(['worker-history.json', 'worker-topics.json'])(
  'hold-reentry never replaces a concurrent %s',
  async (name) => {
    const { registerHistory } = await import('./worker-hold-rollout.js');
    const dir = fs.mkdtempSync(
      path.join(String(process.env.XDG_STATE_HOME), 'private-')
    );
    const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
    const file = path.join(relay_dir, name);
    const root_dir = dir;
    const bytes = JSON.stringify({
      version: 1,
      profile: 'dev',
      workspaces: []
    });

    const result = await registerHistory({
      dir,
      relay_dir,
      approved: [
        { root_dir, origin: 'https://example.invalid', identity: 'id' }
      ],
      now: () => 1,
      active: async () => [root_dir],
      verify: async () => {
        if (!fs.existsSync(file)) {
          fs.writeFileSync(file, bytes, { mode: 0o600 });
        }
        return true;
      }
    });

    expect(result.registered).toEqual([]);
    expect(fs.readdirSync(relay_dir)).toEqual([name]);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  }
);

test('hold-reentry leaves an excluded and a duplicate root untouched beside a registered root', async () => {
  const { registerHistory } = await import('./worker-hold-rollout.js');
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(String(process.env.XDG_STATE_HOME), 'private-'))
  );
  const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
  const file = path.join(relay_dir, 'worker-history.json');
  const approved = ['first', 'second', 'third'].map((name) => ({
    root_dir: fs.mkdtempSync(path.join(dir, name)),
    origin: 'https://example.invalid',
    identity: 'id'
  }));
  const bytes = JSON.stringify({
    version: 1,
    profile: 'dev',
    workspaces: [approved[0], approved[1], approved[1]]
  });
  fs.writeFileSync(file, bytes, { mode: 0o600 });

  const result = await registerHistory({
    dir,
    relay_dir,
    now: Date.now,
    approved,
    active: async () => approved.map(({ root_dir }) => root_dir),
    verify: async () => true
  });

  expect(result.registered).toEqual([approved[0]]);
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
});

test('hold-reentry refuses registration if visibility cannot be rechecked', async () => {
  const { registerHistory } = await import('./worker-hold-rollout.js');
  const dir = fs.mkdtempSync(
    path.join(String(process.env.XDG_STATE_HOME), 'private-')
  );
  const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
  const active = vi
    .fn()
    .mockResolvedValueOnce([dir])
    .mockRejectedValueOnce(new Error('unavailable'));

  const result = registerHistory({
    dir,
    relay_dir,
    now: Date.now,
    active,
    verify: async () => true,
    approved: [
      { root_dir: dir, origin: 'https://example.invalid', identity: 'id' }
    ]
  });

  await expect(result).rejects.toThrow('unavailable');
  expect(fs.readdirSync(relay_dir)).toEqual([]);
});

/** The rollout reads the clock and waits on its own. */
function rolloutClock() {
  vi.useFakeTimers({
    now: 1_000,
    toFake: ['Date', 'setTimeout', 'clearTimeout']
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

/** @param {string[]} names */
function registeredRoots(names) {
  const relay_dir = fs.realpathSync(
    fs.mkdtempSync(path.join(String(process.env.XDG_STATE_HOME), 'relay-'))
  );
  const registered = names.map((name) => ({
    root_dir: fs.mkdtempSync(path.join(relay_dir, name)),
    origin: 'https://example.invalid',
    identity: 'id'
  }));
  fs.writeFileSync(
    path.join(relay_dir, 'worker-history.json'),
    JSON.stringify({ version: 1, profile: 'dev', workspaces: registered }),
    { mode: 0o600 }
  );
  /** @type {Record<string,any>} */
  const results = Object.fromEntries(
    registered.map((item) => [item.root_dir, {}])
  );
  return { relay_dir, registered, results, save: () => {} };
}

test('hold-reentry observes live state after the registration deadline without registering again', async () => {
  rolloutClock();
  const { observeTargets, registerHistory } =
    await import('./worker-hold-rollout.js');
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(String(process.env.XDG_STATE_HOME), 'private-'))
  );
  const relay_dir = fs.mkdtempSync(path.join(dir, 'relay-'));
  const approved = ['first', 'second'].map((name) => ({
    root_dir: fs.mkdtempSync(path.join(dir, name)),
    origin: 'https://example.invalid',
    identity: 'id'
  }));
  const options = {
    dir,
    relay_dir,
    approved,
    now: Date.now,
    active: async () => approved.map(({ root_dir }) => root_dir),
    verify: async () => true
  };
  const { deadline } = await registerHistory(options);
  const files = [
    path.join(dir, 'registration.json'),
    path.join(relay_dir, 'worker-history.json')
  ];
  const bytes = files.map((file) => fs.readFileSync(file, 'utf8'));
  vi.setSystemTime(deadline + 3_600_000);
  let looks = 0;

  const { registered } = await registerHistory(options);
  const observed = observeTargets({
    relay_dir,
    registered,
    results: Object.fromEntries(approved.map((item) => [item.root_dir, {}])),
    window_ms: 60_000,
    status: async () => {
      looks++;
      return {};
    },
    check: async (item) => ({
      reason: item === approved[0] || looks > 2 ? null : 'history'
    }),
    save: () => {}
  });
  await vi.advanceTimersByTimeAsync(60_000);

  expect(await observed).toBe(2);
  expect(files.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(bytes);
});

test('hold-reentry ends its own window short while one target stays on the old route', async () => {
  rolloutClock();
  const { observeTargets } = await import('./worker-hold-rollout.js');
  const fixed = registeredRoots(['first', 'second']);
  const [first, second] = fixed.registered;

  const observed = observeTargets({
    ...fixed,
    window_ms: 10_000,
    status: async () => ({}),
    check: async (item) => ({
      reason: item === first ? null : 'awaiting_cutover'
    })
  });
  await vi.advanceTimersByTimeAsync(10_000);

  expect(await observed).toBe(1);
  expect(fixed.results[second.root_dir].reason).toBe('awaiting_cutover');
});

test('hold-reentry leaves an answer slower than the window unconfirmed', async () => {
  rolloutClock();
  const { observeTargets } = await import('./worker-hold-rollout.js');
  const fixed = registeredRoots(['first', 'slow']);
  const [first, slow] = fixed.registered;
  let ended = 0;

  const observed = observeTargets({
    ...fixed,
    window_ms: 10_000,
    status: async () => ({}),
    check: async (item) => {
      if (item !== first) {
        await new Promise((resolve) => setTimeout(resolve, 25_000));
      }
      return { reason: null };
    }
  }).then((success) => {
    ended = Date.now();
    return success;
  });
  await vi.advanceTimersByTimeAsync(40_000);

  expect(await observed).toBe(1);
  expect(ended).toBe(11_000);
  expect(fixed.results[slow.root_dir].reason).toBe('unconfirmed');
});

test('hold-reentry isolates each deployed commit once and keeps the first receipt', async () => {
  const { isolatedCheck } = await import('./worker-hold-rollout.js');
  const dir = fs.mkdtempSync(
    path.join(String(process.env.XDG_STATE_HOME), 'private-')
  );
  const first = path.join(dir, 'isolation.json');
  fs.writeFileSync(first, '{"sha":"earlier"}', { mode: 0o600 });
  const execute = vi.fn((_command, /** @type {string[]} */ args) => {
    const report = String(
      args.find((arg) => arg.startsWith('--outputFile='))
    ).slice('--outputFile='.length);
    fs.mkdirSync(path.join(path.dirname(report), 'home-1'));
    const names = [
      'same inquiry',
      'fresh Codex',
      'asks once',
      'interrupted enter',
      'fences legacy delivery',
      'same issue across two',
      'process and consumes each handoff'
    ];
    fs.writeFileSync(
      report,
      JSON.stringify({
        success: true,
        testResults: [
          {
            assertionResults: names.map((title) => ({
              title,
              status: 'passed'
            }))
          }
        ]
      })
    );
    return { status: 0 };
  });
  const run = (/** @type {string} */ sha) =>
    isolatedCheck(dir, sha, ID, /** @type {any} */ (execute));

  const passed = [
    run('a'.repeat(40)),
    run('a'.repeat(40)),
    run('b'.repeat(40))
  ];

  expect(passed).toEqual([true, true, true]);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(fs.readFileSync(first, 'utf8')).toBe('{"sha":"earlier"}');
});

test('switches a large workspace on the first check with recovered facts before the boundary', async () => {
  for (const [bead_id, kind] of [
    ...Array.from({ length: 30 }, (_, i) => ['UI-many' + i, 'dispatched']),
    ['manual', 'operation_failed']
  ]) {
    const file = beadTimelinePath(ROOT, bead_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        event_id: `${kind}:${bead_id}:op-1`,
        at: 1,
        bead_id,
        kind,
        summary: 'old'
      })
    );
  }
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
  const cutovers = /** @type {number[]} */ ([]);
  const transition = deliveries.createDeliveryTransition({
    root_dir: ROOT,
    owner,
    feed,
    relay: async () => {
      const at = Date.now() / 1000;
      const row = { root_dir: ROOT, mode: 'legacy', epoch: 'stable', at };
      return { version: 1, pid: 5, at, workspaces: [row] };
    },
    hub: async (op, data) => {
      if (op === 'cutover') {
        cutovers.push(data.history_seq);
        Object.assign(status, data, { mode: 'discord_only' });
      }
      return { ...status };
    }
  });

  const switched = await transition.reconcile();

  expect(switched).toBe(true);
  expect(cutovers).toEqual([31]);
  expect(feed.read({ after: 31 }).events).toEqual([]);
});

test('keeps the old route when the relay is gone by the end of recovery', async () => {
  for (let i = 0; i < 30; i++) {
    const bead_id = 'UI-many' + i;
    const file = beadTimelinePath(ROOT, bead_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        event_id: `dispatched:${bead_id}:one`,
        at: 1,
        bead_id,
        kind: 'dispatched',
        summary: 'old'
      })
    );
  }
  const feed = createHistoryFeed({ workspace_root: ROOT });
  const owner = createNoticeOwner({
    workspace_root: ROOT,
    feed,
    notifier: /** @type {any} */ ({})
  });
  const cutover = vi.fn();
  let connected = true;
  const transition = deliveries.createDeliveryTransition({
    root_dir: ROOT,
    owner,
    feed,
    relay: async () => {
      const at = Date.now() / 1000 - (connected ? 0 : 60);
      connected = false;
      const row = { root_dir: ROOT, mode: 'legacy', epoch: 'stable', at };
      return { version: 1, pid: 5, at, workspaces: [row] };
    },
    hub: async (op) => {
      if (op === 'cutover') {
        cutover();
      }
      return {
        version: 1,
        ok: true,
        mode: 'legacy',
        epoch: 'stable',
        cursor: 15,
        bridge_connected: true
      };
    }
  });

  const switched = await transition.reconcile();

  expect(switched).toBe(false);
  expect(cutover).not.toHaveBeenCalled();
  expect(owner.getCutover().continuity).toBeUndefined();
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

/**
 * A Worker stopped on `wait` whose recovery evidence never appears, so only a
 * person can continue it.
 *
 * @param {string} wait
 * @param {Parameters<typeof resuming>[0]} [script]
 * @param {Parameters<typeof resuming>[1]} [seams]
 */
async function stopped(wait, script = [], seams = {}) {
  const w = resuming(script, { recoveryReady: async () => false, ...seams });
  w.store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: {
      worker_decision: { version: 1, outcome: { action: 'reconcile' } }
    }
  });
  await w.observe({ wait });
  return {
    ...w,
    stop: () => w.inspect().stop_id,
    /** @param {any} [input] */
    press: (input) =>
      w.observe({
        resume: true,
        person: true,
        stop_id: w.inspect().stop_id,
        ...input
      }),
    /** @param {string} turn
     * @param {string} [reason] */
    async stopAgain(turn, reason = wait) {
      w.current.turn = turn;
      await w.observe({ wait: reason });
    }
  };
}

const GRANT = 'main에 push해도 된다.\n대상은 "UI-1" 하나다.';

test.each([
  'authority',
  'credential',
  'no_progress',
  'unclassified',
  'verification',
  'reconcile',
  'failure',
  'environment'
])('human_resume continues an open %s wait once', async (wait) => {
  const w = await stopped(wait);

  const result = await w.press();

  expect(result).toMatchObject({ ok: true });
  expect(w.requests).toHaveLength(1);
  expect(w.inspect()).toMatchObject({ phase: 'work', authorized: true });
});

test('human_resume sends one request for presses from two screens', async () => {
  const w = await stopped('authority');
  const worker = w.worker();
  const press = { resume: true, person: true, stop_id: w.stop() };

  const results = await Promise.all([
    worker.observe(ID, press),
    worker.observe(ID, press)
  ]);

  expect(w.requests).toHaveLength(1);
  expect(results[1]).toMatchObject({ ok: false, reason: 'already_resumed' });
});

test('human_resume confirms a lost reply after a restart without sending again', async () => {
  const w = await stopped('authority', ['lost']);
  await w.press({ grant: GRANT });
  await w.observe({});
  w.settle('completed');

  await w.press({ grant: GRANT });
  await w.observe({});

  expect(w.requests).toHaveLength(1);
  expect(w.inspect()).toMatchObject({ phase: 'work', grant: { text: GRANT } });
});

test('human_resume delivers a reservation the server saved before it restarted', async () => {
  let reachable = false;
  const w = await stopped('authority');
  const crashed = sessions.createWorkerSession({
    root_dir: ROOT,
    store: w.store,
    quiescent: () => true,
    authorize: async () => true,
    recoveryReady: async () => false,
    hub: () => {
      reachable = true;
      return new Promise(() => {});
    }
  });
  void crashed.observe(ID, {
    resume: true,
    person: true,
    stop_id: w.stop(),
    grant: GRANT
  });
  await vi.waitFor(() => expect(reachable).toBe(true));

  await w.observe({});

  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant.text).toBe(GRANT);
});

test.each(['refused', 'lost'])(
  'human_resume answers a %s delivery as still pending',
  async (outcome) => {
    const w = await stopped(
      'authority',
      /** @type {('refused'|'lost')[]} */ ([outcome])
    );

    const result = await w.press();

    expect(result).toMatchObject({ ok: true, pending: 'delivery' });
    expect(w.store.snapshot(ROOT).attempts[ID].continuity).toMatchObject({
      reserved: true
    });
  }
);

test('answers the resume of a plain pause as pending while its delivery repeats', async () => {
  const w = resuming(['refused']);
  await w.observe({ pause: true });

  const result = await w.observe({ resume: true, person: true });
  w.wait(30_000);
  await w.observe({});

  expect(result).toMatchObject({ ok: true, pending: 'delivery' });
  expect(w.inspect().phase).toBe('work');
});

test('human_resume keeps the permission through a refused delivery and its retry', async () => {
  const w = await stopped('authority', ['refused']);
  await w.press({ grant: GRANT });
  const { grant } = w.inspect();

  w.wait(30_000);
  await w.observe({});

  expect(new Set(w.requests).size).toBe(2);
  expect(w.texts[1]).toBe(w.texts[0]);
  expect(w.inspect()).toMatchObject({ phase: 'work', grant });
});

test('human_resume forgets the permission once the hub used up its retries', async () => {
  const w = await stopped('authority', Array(3).fill('refused'));
  await w.press({ grant: GRANT });
  for (let i = 0; i < 4; i++) {
    w.wait(30_000);
    await w.observe({});
  }

  expect(w.requests).toHaveLength(3);
  expect(
    w.store.snapshot(ROOT).attempts[ID].continuity?.reserved
  ).toBeUndefined();
  expect(w.inspect()).toMatchObject({
    phase: 'waiting',
    wait: 'authority',
    reason: 'resume_refused'
  });
  expect(w.inspect().grant).toBeUndefined();
});

test.each([
  [false, 'owner_mismatch'],
  ['prerequisite_unmet', 'prerequisite_unmet']
])(
  'human_resume leaves nothing behind when the owner check answers %s',
  async (answer, reason) => {
    const authorize = vi.fn(async () => /** @type {any} */ (answer));
    const w = await stopped('authority', [], { authorize });

    const result = await w.press({ grant: GRANT });
    authorize.mockResolvedValue(true);
    await w.observe({});

    expect(result).toEqual({ ok: false, reason, closed: false });
    expect(w.requests).toHaveLength(0);
    expect(w.inspect()).toMatchObject({ phase: 'waiting', slot: null });
    expect(w.inspect().grant).toBeUndefined();
  }
);

test('human_resume waits for a slot and then delivers the same permission', async () => {
  let free = false;
  const w = await stopped('authority', [], { canRun: () => free });

  const result = await w.press({ grant: GRANT });
  await w.observe({});
  expect(w.requests).toHaveLength(0);
  free = true;
  await w.observe({});

  expect(result).toMatchObject({ ok: true, pending: 'slot_wait' });
  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant.text).toBe(GRANT);
});

test('keeps an earlier reservation when a second press meets another owner', async () => {
  let free = false;
  const authorize = vi.fn(async () => true);
  const w = await stopped('authority', [], { canRun: () => free, authorize });
  await w.press({ grant: GRANT });
  free = true;
  authorize.mockResolvedValueOnce(false);

  const result = await w.press();
  await w.observe({});

  expect(result).toMatchObject({ ok: true, pending: 'delivery' });
  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant.text).toBe(GRANT);
});

test('human_resume continues a paused authority wait once', async () => {
  const w = await stopped('authority');
  const stop = w.stop();
  await w.observe({ pause: true });
  expect(w.inspect()).toMatchObject({ phase: 'paused', stop_id: stop });

  await w.press();
  await w.observe({});

  expect(w.requests).toHaveLength(1);
  expect(w.store.snapshot(ROOT).attempts[ID]).toMatchObject({
    status: 'running',
    continuity: { phase: 'work' }
  });
});

test('returns a paused prerequisite wait to waiting without a resume', async () => {
  const w = await stopped('prerequisite');
  await w.observe({ pause: true });

  await w.press();

  expect(w.requests).toHaveLength(0);
  expect(w.inspect()).toMatchObject({ phase: 'waiting', wait: 'prerequisite' });
});

test('keeps a paused wait paused when its resume is refused', async () => {
  const w = await stopped('authority', [], { authorize: async () => false });
  await w.observe({ pause: true });

  const result = await w.press();

  expect(result).toMatchObject({ ok: false, reason: 'owner_mismatch' });
  expect(w.inspect()).toMatchObject({ phase: 'paused', paused: true });
  expect(w.store.snapshot(ROOT).attempts[ID].status).toBe('paused');
});

test.each([
  ['pause', { pause: true }],
  ['withdrawal', { close: 'removed' }]
])(
  'human_resume drops a waiting reservation and its permission on %s',
  async (_label, input) => {
    let free = false;
    const w = await stopped('authority', [], { canRun: () => free });
    await w.press({ grant: GRANT });

    await w.observe(input);
    free = true;
    await w.observe({});

    expect(w.requests).toHaveLength(0);
    expect(w.inspect().grant).toBeUndefined();
    expect(w.inspect().pending_resume).toBeNull();
  }
);

test('replaces an undelivered permission with the latest text', async () => {
  let free = false;
  const w = await stopped('authority', [], { canRun: () => free });
  await w.press({ grant: 'push만' });
  const { grant } = w.inspect();

  await w.press({ grant: GRANT });
  await w.press();
  free = true;
  await w.observe({});

  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant.text).toBe(GRANT);
  expect(w.inspect().grant.id).not.toBe(grant.id);
});

test('says another permission was not added while the first may already be delivered', async () => {
  const w = await stopped('authority', ['lost']);
  await w.press({ grant: 'push만' });

  const result = await w.press({ grant: GRANT });

  expect(result).toMatchObject({
    ok: true,
    pending: 'delivery',
    reason: 'resume_reserved'
  });
  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant.text).toBe('push만');
});

test('leaves an automatic resume in flight alone', async () => {
  const w = await stopped('authority', ['lost'], {
    recoveryReady: async () => true
  });
  await w.observe({ handoff: 'recovery:7' });

  const result = await w.press({ grant: GRANT });

  expect(result).toMatchObject({ ok: false, reason: 'resume_reserved' });
  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant).toBeUndefined();
});

test('withholds a reserved resume once its stop became a question', async () => {
  let free = false;
  const w = await stopped('authority', [], { canRun: () => free });
  await w.press({ grant: GRANT });
  w.store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { worker_decision: { version: 1, outcome: { action: 'ask' } } }
  });
  free = true;

  const result = await w.observe({});

  expect(result).toMatchObject({ ok: false, reason: 'stop_changed' });
  expect(w.requests).toHaveLength(0);
  expect(w.inspect().grant).toBeUndefined();
});

test('ends the permission when a person pauses and resumes the continued run', async () => {
  const w = await stopped('authority');
  await w.press({ grant: GRANT });
  await w.observe({ pause: true });

  await w.observe({ resume: true, person: true });

  expect(w.inspect().phase).toBe('work');
  expect(w.inspect().grant).toBeUndefined();
});

test('records the permission verbatim beside a one-line instruction', async () => {
  const w = await stopped('authority');
  const stop = w.stop();

  await w.press({ grant: GRANT });

  const { grant } = w.inspect();
  expect(grant).toEqual({
    id: expect.any(String),
    stop,
    source: 'ui',
    text: GRANT,
    at: expect.any(Number)
  });
  expect(w.texts[0]).not.toContain('\n');
  expect(w.texts[0]).toContain(grant.id);
  expect(w.texts[0]).toContain(stop);
  expect(w.texts[0]).toContain('execution-resume.md');
  expect(w.texts[0]).not.toContain('push');
});

test('publishes the stop but never the permission text', async () => {
  const w = await stopped('authority', [], { canRun: () => false });
  await w.press({ grant: GRANT });

  const queue = w.store.snapshot(ROOT);

  expect(queue.attempts[ID].continuity).toEqual({
    phase: 'waiting',
    slot: false,
    reason: 'slot_wait',
    wait: 'authority',
    stop_id: w.stop(),
    reserved: true
  });
  expect(JSON.stringify(queue)).not.toContain('push');
});

test('refuses a permission written for an earlier stop of the same attempt', async () => {
  const w = await stopped('authority');
  const seen = w.stop();
  await w.press();
  await w.stopAgain('t2');
  expect(w.stop()).not.toBe(seen);

  const first = await w.press({ stop_id: seen, grant: GRANT });
  const resent = await w.press({ stop_id: seen, grant: GRANT });

  expect([first.reason, resent.reason]).toEqual([
    'stop_changed',
    'stop_changed'
  ]);
  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant).toBeUndefined();
});

test('ends the permission at the next stop', async () => {
  const w = await stopped('authority');
  await w.press({ grant: GRANT });
  expect(w.inspect().grant.text).toBe(GRANT);

  await w.stopAgain('t2');
  expect(w.inspect().grant).toBeUndefined();
  await w.press();

  expect(w.requests).toHaveLength(2);
  expect(w.inspect().grant).toBeUndefined();
});

test('gives an automatic continuation no permission', async () => {
  const w = await stopped('authority', [], { recoveryReady: async () => true });
  await w.press({ grant: GRANT });
  await w.stopAgain('t2', 'prerequisite');

  await w.observe({ handoff: 'prerequisite:t2' });

  expect(w.requests).toHaveLength(2);
  expect(w.inspect().grant).toBeUndefined();
});

test('refuses a permission on a wait that asks for none', async () => {
  const w = await stopped('credential');

  const result = await w.press({ grant: GRANT });

  expect(result).toMatchObject({ ok: false, reason: 'grant_not_accepted' });
  expect(w.requests).toHaveLength(0);
});

test('keeps instructions on an authority wait an instruction', async () => {
  const w = await stopped('authority');

  await w.press({ text: '먼저 검사부터' });

  expect(w.inspect()).toMatchObject({
    phase: 'work',
    instructions: '먼저 검사부터'
  });
  expect(w.inspect().grant).toBeUndefined();
});

test('names a stop recorded before stops had ids on its first observation', async () => {
  const w = await stopped('authority');
  const { stop_id, ...older } = w.inspect();
  expect(stop_id).toEqual(expect.any(String));
  writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', older);

  await w.observe({});
  const named = w.stop();
  await w.observe({});

  expect(named).toEqual(expect.any(String));
  expect(w.stop()).toBe(named);
});

test('keeps the earlier reservation when its new permission cannot be saved', async () => {
  const w = await stopped('authority', [], { canRun: () => false });
  await w.press({ grant: GRANT });
  const dir = hubAttemptDirectory(ROOT, ID);
  fs.chmodSync(dir, 0o500);

  const result = await w
    .press({ grant: 'push만' })
    .finally(() => fs.chmodSync(dir, 0o700));

  expect(result).toMatchObject({ ok: true, reason: 'resume_reserved' });
  expect(w.inspect().grant.text).toBe(GRANT);
});

test('refuses a resume whose reservation cannot be saved', async () => {
  const w = await stopped('authority');
  const stop_id = w.stop();
  const dir = hubAttemptDirectory(ROOT, ID);
  fs.chmodSync(dir, 0o500);

  const result = await w
    .press({ stop_id, grant: GRANT })
    .finally(() => fs.chmodSync(dir, 0o700));

  expect(result).toMatchObject({ ok: false, reason: 'reservation_failed' });
  expect(w.requests).toHaveLength(0);
});

/**
 * What an observation of the issue says about the current stop.
 *
 * @param {Awaited<ReturnType<typeof stopped>>} w
 * @param {{ ids: string[], waits: boolean, ready?: boolean }} reading
 */
const fixes = (w, { ids, waits, ready = false }) => ({
  stop: w.stop(),
  base: ['UI-old'],
  ids,
  waits,
  ready
});

test('keeps what it stopped on while it waits for the issue that fixes it', async () => {
  const w = await stopped('authority');
  const stop_id = w.stop();

  await w.observe({ fixes: fixes(w, { ids: ['UI-9'], waits: true }) });
  const { continuity } = w.store.snapshot(ROOT).attempts[ID];
  await w.observe({ fixes: fixes(w, { ids: [], waits: false }) });

  expect(continuity).toMatchObject({
    reason: 'prerequisite',
    wait: 'prerequisite',
    stop_id,
    original_wait: 'authority',
    fix_ids: ['UI-9']
  });
  expect(w.store.snapshot(ROOT).attempts[ID].continuity).toEqual({
    phase: 'waiting',
    slot: false,
    reason: 'authority',
    wait: 'authority',
    stop_id
  });
});

test('ignores what was read for an earlier stop', async () => {
  const w = await stopped('authority');
  const earlier = fixes(w, { ids: ['UI-9'], waits: true });
  await w.press();
  await w.stopAgain('t2');

  await w.observe({ fixes: earlier });

  expect(w.inspect()).toMatchObject({ wait: 'authority' });
  expect(w.inspect().fixes).toBeUndefined();
});

test('leaves a reserved resume on the stop a person pressed', async () => {
  let room = false;
  const w = await stopped('authority', [], { canRun: () => room });
  await w.press({ grant: GRANT });

  await w.observe({ fixes: fixes(w, { ids: ['UI-9'], waits: true }) });
  room = true;
  await w.observe({});

  expect(w.requests).toHaveLength(1);
  expect(w.inspect()).toMatchObject({ phase: 'work', grant: { text: GRANT } });
});

test('takes a permission for the original stop once its fixes are closed', async () => {
  const w = await stopped('authority');
  await w.observe({ fixes: fixes(w, { ids: ['UI-9'], waits: true }) });
  const early = await w.press({ grant: GRANT });
  await w.observe({
    fixes: fixes(w, { ids: ['UI-9'], waits: true, ready: true })
  });

  const result = await w.press({ grant: GRANT });

  expect(early.ok).toBe(false);
  expect(result.ok).toBe(true);
  expect(w.requests).toHaveLength(1);
  expect(w.inspect().grant.text).toBe(GRANT);
});

test('keeps the place of a reserved resume across later presses', async () => {
  const w = await stopped('authority', [], { canRun: () => false });
  await w.press();

  w.wait(5000);
  await w.press({ text: '나중 지시' });

  expect(w.inspect().reserved_at).toBe(1_000_000);
});

describe('a window that did something else after it stopped', () => {
  /**
   * An authority stop whose resume waits for a slot the test hands out.
   *
   * @param {Parameters<typeof stopped>[2]} [seams]
   * @param {Parameters<typeof stopped>[1]} [script]
   */
  async function reserved(seams = {}, script = []) {
    let room = false;
    const w = await stopped('authority', script, {
      canRun: () => room,
      ...seams
    });
    const stop_id = w.stop();
    await w.press({ grant: GRANT });
    return {
      ...w,
      stop_id,
      free() {
        room = true;
      }
    };
  }

  test.each(
    /** @type {[string, Record<string, any>, () => boolean][]} */ ([
      ['a prompt typed in the window', { turn: 't2' }, () => false],
      ['a newer process', { turn: 't2', generation: 72 }, () => true],
      [
        'a turn nobody can explain',
        { turn: 't2' },
        () => {
          throw new Error('transcript gone');
        }
      ]
    ])
  )(
    'ends the reservation and its permission on %s',
    async (_label, change, onlyCompacted) => {
      const w = await reserved({ onlyCompacted });

      Object.assign(w.current, change);
      w.free();
      await w.observe({});
      await w.observe({});

      expect(w.requests).toHaveLength(0);
      expect(w.inspect()).toMatchObject({
        phase: 'waiting',
        wait: 'authority',
        pending_resume: null
      });
      expect(w.inspect().grant).toBeUndefined();
      expect(w.stop()).not.toBe(w.stop_id);
    }
  );

  test('takes a new press for the stop that followed', async () => {
    const w = await reserved();
    w.current.turn = 't2';
    w.free();
    await w.observe({});

    const old = await w.press({ stop_id: w.stop_id, grant: GRANT });
    const result = await w.press({ grant: 'push만' });

    expect(old).toMatchObject({ ok: false, reason: 'stop_changed' });
    expect(result.ok).toBe(true);
    expect(w.requests).toHaveLength(1);
    expect(w.inspect().grant).toMatchObject({ text: 'push만' });
  });

  test('delivers the same reservation once after an idle session compacted itself', async () => {
    const seen = /** @type {number[][]} */ ([]);
    const w = await reserved({
      onlyCompacted: (_attempt, from, to) => {
        seen.push([from, to]);
        return true;
      }
    });
    const { grant } = w.inspect();

    Object.assign(w.current, { turn: 'summary', cursor: 200 });
    await w.observe({});
    const waiting = [w.stop(), w.inspect().grant];
    w.free();
    await w.observe({});
    await w.observe({});

    expect(seen).toEqual([[80, 200]]);
    expect(waiting).toEqual([w.stop_id, grant]);
    expect(w.requests).toHaveLength(1);
    expect(w.inspect()).toMatchObject({ phase: 'work', grant });
  });

  test('keeps the retries of a refused delivery through a compaction', async () => {
    const w = await reserved(
      { canRun: () => true, onlyCompacted: () => true },
      Array(9).fill('refused')
    );

    w.current.turn = 'summary';
    for (let i = 0; i < 5; i++) {
      w.wait(30_000);
      await w.observe({});
    }

    expect(w.requests).toHaveLength(3);
    expect(w.stop()).toBe(w.stop_id);
    expect(w.inspect().reason).toBe('resume_refused');
  });

  test.each([
    ['refuses the dialog of the earlier stop', () => false, 'stop_changed', 0],
    ['takes the dialog opened before a compaction', () => true, undefined, 1]
  ])(
    '%s although nobody had reserved anything',
    async (_label, onlyCompacted, reason, sent) => {
      const w = await stopped('authority', [], { onlyCompacted });
      const stop_id = w.stop();
      w.current.turn = 't2';

      const result = await w.press({ stop_id, grant: GRANT });

      expect(result.reason).toBe(reason);
      expect(w.requests).toHaveLength(sent);
      expect(w.inspect().grant?.text).toBe(sent ? GRANT : undefined);
    }
  );

  test('stays paused when the press meets another stop', async () => {
    const w = await stopped('authority');
    await w.observe({ pause: true });
    w.current.turn = 't2';

    const result = await w.press({ grant: GRANT });

    expect(result).toMatchObject({ ok: false, reason: 'stop_changed' });
    expect(w.inspect()).toMatchObject({ phase: 'paused', paused: true });
    expect(w.requests).toHaveLength(0);
  });

  test.each([
    [
      'keeps',
      true,
      { wait: 'prerequisite', fixes: { base: ['UI-old'], ids: ['UI-9'] } }
    ],
    [
      'starts over',
      false,
      { wait: 'authority', fixes: { base: null, ids: [] } }
    ]
  ])(
    '%s the issues that fix the stop when only a compaction is %s',
    async (_label, only, expected) => {
      const w = await stopped('authority', [], { onlyCompacted: () => only });
      await w.observe({ fixes: fixes(w, { ids: ['UI-9'], waits: true }) });

      w.current.turn = 't2';
      await w.observe({});

      expect(w.inspect()).toMatchObject({
        ...expected,
        fixes: { ...expected.fixes, stop: w.stop() }
      });
    }
  );
});

test('human_resume keeps the retry limit and interval however often it is pressed', async () => {
  const w = await stopped('authority', Array(9).fill('refused'));
  await w.press({ grant: GRANT });

  await w.press({ grant: GRANT });
  await w.press();
  const early = w.requests.length;
  w.wait(29_999);
  await w.press();
  const waiting = w.requests.length;
  w.wait(1);
  await w.press();
  await w.press();
  w.wait(30_000);
  await w.observe({});
  w.wait(30_000);
  await w.observe({});

  expect([early, waiting]).toEqual([1, 1]);
  expect(w.requests).toHaveLength(3);
  expect(w.inspect().reason).toBe('resume_refused');
});

test('human_resume sends the latest text at the time already set for the retry', async () => {
  const w = await stopped('authority', ['refused']);
  await w.press({ grant: 'push만' });

  const result = await w.press({ grant: GRANT });
  const early = w.requests.length;
  w.wait(30_000);
  await w.observe({});

  expect(result).toMatchObject({ ok: true, pending: 'delivery' });
  expect(result.reason).not.toBe('resume_reserved');
  expect(early).toBe(1);
  expect(w.requests).toHaveLength(2);
  expect(w.texts[1]).toContain(w.inspect().grant.id);
  expect(w.inspect().grant.text).toBe(GRANT);
});

test('human_resume counts afresh for a press made after the retries ran out', async () => {
  const w = await stopped('authority', Array(9).fill('refused'));
  await w.press();
  for (let i = 0; i < 3; i++) {
    w.wait(30_000);
    await w.observe({});
  }
  const spent = w.requests.length;

  await w.press();
  for (let i = 0; i < 4; i++) {
    w.wait(30_000);
    await w.observe({});
  }

  expect(spent).toBe(3);
  expect(w.requests).toHaveLength(6);
});

describe('the prerequisites a window keeps while it waits', () => {
  /** Waiting on a prerequisite, with the list the regular check wrote. */
  async function keeping() {
    const w = await stopped('prerequisite', [], {
      recoveryReady: async () => true
    });
    w.store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: {
        prerequisite_wait: {
          stop_id: w.stop(),
          blockers: [{ id: 'UI-9', rig: null, status: 'open' }]
        }
      }
    });
    return {
      ...w,
      waits: () =>
        specAuthoringEvidence(ROOT, createQueueStore().snapshot(ROOT)).flatMap(
          (entry) => entry.blockers.map((blocker) => blocker.id)
        )
    };
  }

  test('survive the saves of the window record and a restart', async () => {
    const w = await keeping();
    w.current.cursor = 90;

    await w.observe({});

    expect(w.waits()).toEqual(['UI-9']);
  });

  test('stop counting while a person holds the window paused', async () => {
    const w = await keeping();

    await w.observe({ pause: true });

    expect(w.waits()).toEqual([]);
  });

  test('stop counting once the window goes on', async () => {
    const w = await keeping();

    await w.observe({ handoff: 'prerequisite:t1' });

    expect(w.inspect().phase).toBe('work');
    expect(w.waits()).toEqual([]);
  });

  test('stay out of the next wait on another prerequisite', async () => {
    const w = await keeping();
    await w.observe({ handoff: 'prerequisite:t1' });

    await w.stopAgain('t2');

    expect(w.requests).toHaveLength(1);
    expect(w.inspect()).toMatchObject({
      phase: 'waiting',
      wait: 'prerequisite'
    });
    expect(w.waits()).toEqual([]);
  });
});
