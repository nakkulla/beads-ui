import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import contract from '../../generated/contracts/worker-continuity.json' with { type: 'json' };
import { hubReply } from '../../test/session-hub.js';
import { createSessionHandoff } from '../ws/worker-handlers.session-handoff.js';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest,
  resumeWorkerAttempt
} from './attach.js';
import { createBdMetadata } from './bd-metadata.js';
import { createDirectionInquiry } from './direction-inquiry.js';
import { HEAD_SHA, MERGE_SHA } from './force/force-attached-fixture.js';
import {
  CLICK,
  attemptRecord,
  conversationRecord,
  operationRecord
} from './force/force-fixture.js';
import {
  BASE_SHA,
  DEPLOY_BLOB,
  LATER_SHA,
  VERIFY_BLOB,
  createRepoForceFixture,
  showEnd
} from './force/force-repo-fixture.js';
import { HALT_CONFIRMED } from './halt-actions.js';
import { createHistoryFeed } from './history-feed.js';
import {
  hubAttemptDirectory,
  readHubRecord,
  writeHubRecord
} from './hub-attempt.js';
import { createNoticeOwner } from './notice-owner.js';
import { createQueueStore } from './queue-store.js';
import { resolutionItem, resolutionRoot } from './repo-resolution.js';
import {
  createFailureConversationLauncher,
  createResolveSession
} from './resolve-session.js';
import { createScheduler } from './scheduler.js';
import { specAuthoringEvidence } from './spec-authoring.js';
import {
  attemptRecordPath,
  beadTimelinePath,
  directPrerequisitesPath,
  queueFilePath,
  workspaceSlug,
  workspaceStateDir
} from './state-paths.js';
import { humanResumeOf } from './wait-judgment.js';
import { windowDigest } from './window-request.js';
import * as deliveries from './worker-delivery.js';
import * as sessions from './worker-session.js';

const ROOT = '/workspace/repo';
const ID = 'UI-1-attempt';
const SID = '019f0327-4d2d-7f20-9c49-bda55c63e03c';
const BEAD = 'UI-1';

/** @param {string} [agent] */
function directFixture(agent = 'codex') {
  const root_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-return-'));
  onTestFinished(() => fs.rmSync(root_dir, { recursive: true, force: true }));
  const delivery = path.join(root_dir, 'delivery');
  fs.mkdirSync(delivery, { mode: 0o700 });
  const file = path.join(delivery, 'v1.sqlite');
  const db = new DatabaseSync(file);
  fs.chmodSync(file, 0o600);
  db.exec(
    'CREATE TABLE direct_prerequisites(root TEXT,bead TEXT,round INTEGER,body TEXT,PRIMARY KEY(root,bead,round))'
  );
  onTestFinished(() => db.close());
  const base = {
    version: 1,
    root_dir,
    bead_id: BEAD,
    round: 1,
    request_id: 'registration'
  };
  const register = {
    ...base,
    operation: 'register',
    evidence: { path: '/private/proof', sha256: 'a'.repeat(64) },
    prerequisites: [{ root_dir, bead_id: 'UI-2', effect: 'closed' }]
  };
  const row = {
    ...base,
    evidence: register.evidence,
    prerequisites: register.prerequisites,
    original_session_id: SID,
    session_id: SID,
    agent,
    worktree: root_dir,
    original_request_id: 'approval',
    frozen: false,
    state: 'registered',
    reservation_id: '',
    origin: { opened_from: { platform: 'telegram', topic: 71 } }
  };
  const save = () =>
    db
      .prepare('INSERT OR REPLACE INTO direct_prerequisites VALUES (?,?,?,?)')
      .run(
        root_dir,
        BEAD,
        row.round,
        JSON.stringify({ ...row, reservation_id: row.reservation_id || null })
      );
  save();
  const issue = {
    id: BEAD,
    status: 'in_progress',
    metadata: /** @type {Record<string,string>} */ ({
      session_ref: agent + ':' + SID + '@host'
    }),
    dependencies: [{ id: 'UI-2', dependency_type: 'blocks' }]
  };
  const context = {
    lose: false,
    code: '',
    now: 1000,
    blocked: false,
    no_status: false,
    hold_on_reserve: false,
    unavailable: '',
    undone_hold: false,
    history_reads: 0,
    check_reply: /** @type {ReturnType<typeof hubReply>|null} */ (null),
    pause_resume: /** @type {ReturnType<typeof barrier>|null} */ (null)
  };
  const target = {
    id: 'UI-2',
    status: 'closed',
    close_reason: '',
    metadata: { exec_receipt: '' }
  };
  /** @type {string[]} */
  const reservations = [];
  /** @type {number[]} */
  const topics = [];
  const tip = 'b'.repeat(40);
  const deployment = { commit: 'd'.repeat(40) };
  /** @param {string[]} args */
  async function gitRun(args) {
    const [cmd, arg, ancestor, descendant] = args;
    let code = 0;
    let stdout = '';
    if (cmd === 'remote' || cmd === 'config') {
      stdout = 'upstream';
    }
    if (cmd === 'rev-parse') {
      stdout = tip;
    }
    if (cmd === 'show') {
      stdout = arg.endsWith('config.toml')
        ? '[deploy]\nscript="repo-ops/script/deploy"'
        : '# repo-ops-deploy-effect-v1';
    }
    if (cmd === 'ls-tree') {
      stdout = '100755 blob ' + 'c'.repeat(40) + '\t' + descendant;
    }
    if (cmd === 'merge-base') {
      const landing = target.close_reason.slice('merged: '.length);
      code =
        (ancestor === landing && descendant === tip) ||
        (ancestor === tip && descendant === tip)
          ? 0
          : 1;
    }
    return { code, stdout, stderr: '' };
  }
  /** @type {string[]} */
  const calls = [];
  const notify = vi.fn();
  const runHub = async (
    /** @type {string[]} */ args,
    /** @type {any} */ options
  ) => {
    const op = args[1];
    const input = JSON.parse(options.input);
    calls.push(op);
    if (op === 'check') {
      return (
        context.check_reply ??
        hubReply({ version: 1, operation: op, outcome: 'completed' })
      );
    }
    if (op === 'status' && context.no_status) {
      throw new Error('status lost');
    }
    if (op === 'resume') {
      reservations.push(input.reservation_id);
      if (context.pause_resume) {
        await context.pause_resume.wait;
      }
      expect(input).toEqual({ ...base, reservation_id: expect.any(String) });
      row.state = context.blocked
        ? 'blocked'
        : context.code
          ? 'waiting'
          : 'delivered';
      if (row.state === 'delivered') {
        topics.push(row.origin.opened_from.topic);
      }
      row.reservation_id = input.reservation_id;
      save();
      if (context.lose) {
        throw new Error('disconnected');
      }
    }
    if (op === 'cancel') {
      row.frozen = input.mode === 'freeze';
      if (input.mode === 'cancel' && row.state !== 'claimed') {
        row.state = 'cancelled';
      }
      save();
    }
    return hubReply({
      ...base,
      operation: op,
      state: row.frozen ? 'frozen' : row.state,
      code: context.code || null,
      session_id: row.session_id,
      outcome:
        row.state === 'waiting'
          ? 'in_progress'
          : row.state === 'blocked'
            ? 'refused'
            : 'completed'
    });
  };
  const boot = () => {
    const store = createQueueStore();
    const scheduler = createScheduler(
      /** @type {any} */ ({
        store,
        runHub,
        directLedgerDir: root_dir,
        gitRun,
        runDeployEffect: async () => ({
          code: 0,
          stdout: JSON.stringify({ effect: 1, commit: deployment.commit }),
          stderr: ''
        }),
        now: () => context.now,
        notify: { directPrerequisite: notify },
        bd: {
          readIssue: async (/** @type {string} */ id) => {
            if (id === context.unavailable) {
              throw new Error('lookup interrupted');
            }
            if (
              context.hold_on_reserve &&
              store.snapshot(root_dir).direct_prerequisites[BEAD]?.state ===
                'reserved'
            ) {
              issue.metadata.awaiting_user = 'held';
            }
            return id === BEAD ? issue : target;
          },
          listDeps: async () => issue.dependencies,
          heldSinceRelease: async () => {
            context.history_reads++;
            return context.undone_hold;
          },
          readyBeadIds: async () => {
            throw new Error('offline');
          }
        }
      })
    );
    const request = (/** @type {Record<string,any>} */ p) =>
      scheduler.directPrerequisite(root_dir, { ...base, ...p });
    const check = () => scheduler.checkDirectPrerequisites(root_dir);
    const snapshot = () => store.snapshot(root_dir);
    return { scheduler, store, request, check, snapshot };
  };
  const nextRound = () => {
    base.round += 1;
    base.request_id = 'registration-' + base.round;
    Object.assign(register, base);
    Object.assign(row, base, {
      state: 'registered',
      reservation_id: '',
      frozen: false
    });
    issue.status = 'in_progress';
    save();
  };
  const env = boot();
  const pause = async () => {
    const reply = await env.request(register);
    expect(reply.outcome).toBe('registered');
    await env.check();
    issue.status = 'open';
    env.store.setAutoAdvance(root_dir, true);
  };
  const reserve = () => ({
    operation: 'claim',
    phase: 'reserve',
    session_id: row.session_id,
    reservation_id: row.reservation_id
  });
  return {
    ...env,
    boot,
    nextRound,
    db,
    issue,
    context,
    reservations,
    topics,
    deployment,
    target,
    calls,
    notify,
    row,
    save,
    register,
    pause,
    reserve,
    root_dir
  };
}

test('W2 waits for a deployment that includes the squash commit despite an unrelated success', async () => {
  const env = directFixture();
  env.row.prerequisites[0].effect = 'deployed';
  env.save();
  env.target.close_reason = 'merged: e1d1e060dbe2614b1506b846c6252b4f5c680039';
  env.target.metadata.exec_receipt = 'unit-01:main@' + 'a'.repeat(40);
  await env.pause();

  await env.check();
  const before = env.snapshot().direct_prerequisites[BEAD].reasons;
  env.deployment.commit = 'b'.repeat(40);
  await env.scheduler.rescanWaiting(env.root_dir);
  await env.check();

  expect(before).toEqual([{ bead_id: 'UI-2', code: 'not_deployed' }]);
  expect(env.calls.filter((op) => op === 'resume')).toHaveLength(1);
});

test('W2 lets the ordinary rescan return while the hub restores a direct conversation', async () => {
  const env = directFixture();
  await env.pause();
  const gate = barrier();
  env.context.pause_resume = gate;
  let finished = false;

  const regular = env.scheduler.rescanWaiting(env.root_dir).then(() => {
    finished = true;
  });
  try {
    await vi.waitFor(() => expect(env.reservations).toHaveLength(1));
    expect(finished).toBe(true);
  } finally {
    gate.open();
    await regular;
    await env.check();
  }
});

test.each(['busy', 'not_confirmed', 'mux_unavailable', 'list_failed'])(
  'W1 preserves recovery after the hub check reports %s',
  async (code) => {
    const env = directFixture();
    env.issue.status = 'open';
    env.context.check_reply = hubReply({ code }, 1);

    await env.check();
    const first = env.snapshot().direct_prerequisites[BEAD];
    env.context.check_reply = null;
    const restart = env.boot();
    await restart.check();

    expect(first).toBeUndefined();
    expect(env.calls).not.toContain('cancel');
    expect(restart.snapshot().direct_prerequisites[BEAD]).toMatchObject({
      round: 1,
      recovered: true,
      state: 'waiting'
    });
  }
);

test.each([
  'evidence_invalid',
  'approval_invalid',
  'workspace_changed',
  'worker_owned',
  'bad_request',
  'conflict'
])('W1 refuses a definite check failure for %s', async (code) => {
  const env = directFixture();
  env.context.check_reply = hubReply({ code }, 1);

  const result = await env.request(env.register);

  expect(result.outcome).toBe('refused');
  expect(env.snapshot().direct_prerequisites[BEAD]).toBeUndefined();
});

test.each([124, 127, 1])(
  'W1 keeps an unreadable check result unknown after exit %i',
  async (code) => {
    const env = directFixture();
    env.context.check_reply = { code, stdout: 'truncated', stderr: '' };

    const result = await env.request(env.register);

    expect(result.outcome).toBe('unknown');
  }
);

test('W3 reconciles a matching hub claim after the Worker restarts before confirmation', async () => {
  const env = directFixture();
  await env.pause();
  await env.check();
  await env.request(env.reserve());
  env.row.state = 'claimed';
  env.save();
  env.issue.status = 'in_progress';
  const restarted = env.boot();

  await restarted.check();

  expect(restarted.snapshot().direct_prerequisites[BEAD]).toMatchObject({
    state: 'claimed',
    slot: false
  });
  expect(env.reservations).toHaveLength(1);
});

test('W3 yields a stalled claim slot once and still accepts its later confirmation', async () => {
  const env = directFixture();
  await env.pause();
  await env.check();
  await env.request(env.reserve());
  env.row.state = 'claiming';
  env.save();
  const restarted = env.boot();

  env.context.now += 600000;
  await restarted.check();
  await restarted.check();
  const pending = restarted.snapshot().direct_prerequisites[BEAD];
  env.issue.status = 'in_progress';
  const result = await restarted.request({
    ...env.reserve(),
    phase: 'confirm',
    readback: { status: 'in_progress', session_id: SID }
  });

  expect(pending).toMatchObject({ state: 'claiming', slot: false });
  expect(env.notify).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: 'claim_pending' })
  );
  expect(result.outcome).toBe('claimed');
});

test('W3 retires a pending cancellation when the hub has already consumed the claim', async () => {
  const env = directFixture();
  await env.pause();
  await env.check();
  env.row.state = 'claimed';
  env.save();

  await env.request({ operation: 'cancel', mode: 'cancel' });
  await env.check();

  expect(env.snapshot().direct_prerequisites[BEAD]).toMatchObject({
    state: 'cancelled',
    hub_cancel_pending: false
  });
  expect(env.calls.filter((op) => op === 'cancel')).toHaveLength(1);
});

test.each(['reserved', 'unknown'])(
  'W3 restores an unapplied %s reservation with its original identifier',
  async (state) => {
    const env = directFixture();
    await env.pause();
    env.store.updateDirectPrerequisite(
      env.root_dir,
      env.snapshot().direct_prerequisites[BEAD],
      {
        state: state === 'reserved' ? 'reserved' : 'unknown',
        reservation_id: 'saved-seat',
        slot: true,
        sent_at: env.context.now
      }
    );
    const restarted = env.boot();
    restarted.store.setAutoAdvance(env.root_dir, true);

    env.target.status = 'open';
    await restarted.check();
    const waiting = restarted.snapshot().direct_prerequisites[BEAD];
    env.target.status = 'closed';
    await Promise.all([restarted.check(), restarted.check()]);

    expect(waiting).toMatchObject({
      state: 'waiting',
      reservation_id: 'saved-seat',
      slot: false
    });
    expect(env.reservations).toEqual(['saved-seat']);
    expect(restarted.snapshot().direct_prerequisites[BEAD].state).toBe(
      'delivered'
    );
  }
);

test.each([BEAD, 'UI-2'])(
  'W2 waits five continuous minutes before reporting a failed lookup of %s',
  async (id) => {
    const env = directFixture();
    await env.pause();
    env.target.status = 'open';
    env.context.unavailable = id;

    await env.check();
    env.context.now += 299999;
    await env.check();
    const early = env.snapshot().direct_prerequisites[BEAD];
    const count = env.notify.mock.calls.length;
    env.context.unavailable = '';
    await env.check();
    env.context.unavailable = id;
    env.context.now += 2;
    await env.check();
    const reset = env.snapshot().direct_prerequisites[BEAD];
    const restart = env.boot();
    env.context.now += 300000;
    await restart.check();
    await restart.check();

    expect(early.state).toBe('waiting');
    expect(count).toBe(0);
    expect(reset.state).toBe('waiting');
    expect(restart.snapshot().direct_prerequisites[BEAD].state).toBe(
      'attention'
    );
    expect(env.notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: 'lookup_failed' })
    );
  }
);

test.each([
  ['approval_invalid', 'approval_invalid'],
  ['workspace_changed', 'workspace_changed'],
  ['private-detail', 'hub_blocked']
])(
  'W4 publishes only the contract reason for a blocked %s return',
  async (code, expected) => {
    const env = directFixture();
    await env.pause();
    env.context.blocked = true;
    env.context.code = code;

    await env.check();

    expect(env.snapshot().direct_prerequisites[BEAD].reasons).toEqual([
      { bead_id: BEAD, code: expected }
    ]);
    expect(env.notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: expected })
    );
  }
);

test('W1 repairs a missing second round after a claimed round', async () => {
  const env = directFixture();
  await env.pause();
  await env.check();
  const claim = env.reserve();
  await env.request(claim);
  env.row.state = 'claiming';
  env.save();
  env.issue.status = 'in_progress';
  await env.request({
    ...claim,
    phase: 'confirm',
    readback: { status: 'in_progress', session_id: SID }
  });
  env.row.state = 'claimed';
  env.save();
  env.nextRound();
  const restart = env.boot();

  const missing = await restart.request({ operation: 'status' });
  const reply = await restart.request(env.register);
  await restart.check();

  expect(missing.outcome).toBe('missing');
  expect(reply.outcome).toBe('registered');
  expect(restart.snapshot().direct_prerequisites[BEAD]).toMatchObject({
    round: 2,
    state: 'waiting'
  });
});

test('W1 cancels an unseated second round after a cancelled round', async () => {
  const env = directFixture();
  await env.request({ operation: 'cancel', mode: 'cancel' });
  env.nextRound();

  const claim = await env.request({
    ...env.reserve(),
    reservation_id: 'unseated'
  });
  const cancelled = await env.request({ operation: 'cancel', mode: 'cancel' });
  const late = await env.boot().request(env.register);

  expect(claim.outcome).toBe('refused');
  expect(cancelled.outcome).toBe('cancelled');
  expect(env.row.state).toBe('cancelled');
  expect(late.outcome).toBe('refused');
});

test('W1 keeps a newer request out of an active round', async () => {
  const env = directFixture();
  await env.pause();

  const result = await env.request({
    operation: 'status',
    round: 2,
    request_id: 'other'
  });

  expect(result.outcome).toBe('conflict');
  expect(result).not.toHaveProperty('position');
});

test('W3 protects a delivered replacement from handoff after a refused claim', async () => {
  const env = directFixture('claude');
  await env.pause();
  env.row.session_id = '019f0327-4d2d-7f20-9c49-bda55c63e03d';
  await env.check();
  env.target.status = 'open';
  const handoff = createSessionHandoff(
    /** @type {any} */ ({
      store: env.store,
      readBead: async () => env.issue,
      locate: () => ({ locality: 'local' }),
      locks: { acquire: async () => () => {} }
    })
  );

  const result = await env.request(env.reserve());
  const delivered = env.snapshot().direct_prerequisites[BEAD];
  const transfer = await handoff({ bead_id: BEAD, root_dir: env.root_dir });
  await env.check();

  expect(result.outcome).toBe('refused');
  expect(delivered).toMatchObject({
    state: 'delivered',
    session_id: env.row.session_id,
    slot: false,
    reasons: [{ bead_id: 'UI-2', code: 'not_closed' }]
  });
  expect(transfer).toMatchObject({
    applied: false,
    reason: 'session_unverified'
  });
  expect(env.snapshot().direct_prerequisites[BEAD].slot).toBe(false);
  expect(env.reservations).toHaveLength(1);
});

test('W3 keeps the first delivery deadline across a refused claim and a status read', async () => {
  const env = directFixture();
  await env.pause();
  await env.check();
  const delivered_at = env.context.now;
  env.target.status = 'open';
  await env.request(env.reserve());

  env.context.now += 590000;
  await env.check();
  const status = await env.request({ operation: 'status' });
  const prior = env.snapshot().direct_prerequisites[BEAD];
  env.context.now += 10000;
  await env.check();

  expect(status).toMatchObject({ outcome: 'matched', state: 'delivered' });
  expect(env.calls).not.toContain('status');
  expect(prior).toMatchObject({
    state: 'delivered',
    slot: false,
    delivered_at,
    reasons: [{ bead_id: 'UI-2', code: 'not_closed' }]
  });
  expect(env.snapshot().direct_prerequisites[BEAD]).toMatchObject({
    state: 'delivered',
    delivered_at,
    slot: false
  });
  expect(env.notify).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: 'claim_pending' })
  );
});

test('W1 leaves an unreadable direct file untouched during status and recovery', async () => {
  const env = directFixture();
  await env.pause();
  const file = directPrerequisitesPath(env.root_dir);
  fs.writeFileSync(file, '{');
  const restart = env.boot();
  restart.store.setAutoAdvance(env.root_dir, true);
  env.calls.length = 0;

  const status = await restart.request({ operation: 'status' });
  const register = await restart.request(env.register);
  await restart.check();

  expect([status.outcome, register.outcome]).toEqual(['unknown', 'unknown']);
  expect(env.calls).toEqual([]);
  expect(fs.readFileSync(file, 'utf8')).toBe('{');
});

test('W1 isolates a malformed ledger row without treating its issue as missing', async () => {
  const env = directFixture();
  env.db
    .prepare('INSERT INTO direct_prerequisites VALUES (?,?,?,?)')
    .run(env.root_dir, 'UI-other', 1, '{');
  env.issue.status = 'open';

  const invalid = await env.request({
    operation: 'status',
    bead_id: 'UI-other'
  });
  const absent = await env.request({
    operation: 'status',
    bead_id: 'UI-absent'
  });
  await env.check();

  expect(invalid.outcome).toBe('unknown');
  expect(absent.outcome).toBe('missing');
  expect(env.snapshot().direct_prerequisites[BEAD]).toMatchObject({
    state: 'waiting',
    recovered: true
  });
});

test('W2 respects a runner outage while ignoring unrelated account usage limits', async () => {
  const env = directFixture();
  await env.pause();
  const holds = env.store.providerHolds;
  const outage = holds.enter({
    runner: 'codex',
    origin: env.root_dir,
    target: { kind: 'outage', model: 'test', account: null }
  });
  holds.enter({
    runner: 'codex',
    origin: env.root_dir,
    target: { kind: 'usage_limit', model: 'test', account: 'another' }
  });
  holds.enter({
    runner: 'claude',
    origin: env.root_dir,
    target: { kind: 'outage', model: 'test', account: null }
  });
  env.target.status = 'open';

  await env.check();
  const reasons = env.snapshot().direct_prerequisites[BEAD].reasons;
  env.target.status = 'closed';
  await env.check();
  const during = env.reservations.length;
  holds.remove(String(outage?.target_id));
  await env.check();

  expect(reasons).toEqual([{ bead_id: 'UI-2', code: 'not_closed' }]);
  expect(during).toBe(0);
  expect(env.reservations).toHaveLength(1);
});

test('W3 yields a full slot and waits for a free one without consuming a Worker attempt', async () => {
  const env = directFixture();
  await env.pause();
  env.store.setSlots(env.root_dir, {
    slots: 1,
    expected_revision: env.snapshot().revision
  });
  env.store.appendAttempt(env.root_dir, {
    expected_revision: env.snapshot().revision,
    attempt: {
      attempt_id: 'busy',
      bead_id: 'UI-3',
      status: 'running',
      transport: 'hub',
      hub_phase: 'live',
      continuity: { slot: true, phase: 'work' }
    }
  });

  await env.check();
  const queued = env.snapshot().direct_prerequisites[BEAD];
  env.store.updateAttempt(env.root_dir, {
    attempt_id: 'busy',
    patch: { status: 'done', hub_phase: 'closed' }
  });
  await env.check();

  expect(queued.reservation_id).toBeNull();
  expect(env.calls.filter((op) => op === 'resume')).toHaveLength(1);
  expect(Object.keys(env.snapshot().attempts)).toEqual(['busy']);
});

test('W3 asks only for status when a lost reply persists beyond the slot timeout', async () => {
  const env = directFixture();
  await env.pause();
  env.context.lose = true;
  env.context.no_status = true;
  await env.check();
  const restart = env.boot();
  env.context.now += 600001;

  await restart.check();
  await restart.check();

  expect(restart.snapshot().direct_prerequisites[BEAD]).toMatchObject({
    state: 'unknown',
    slot: false
  });
  expect(env.notify).toHaveBeenCalledTimes(1);
  expect(env.reservations).toHaveLength(1);
});

test('C2 waits for the original relay to reconnect and keeps its reservation through a draft', async () => {
  const env = directFixture();
  await env.pause();
  env.context.code = 'relay_unconfirmed';
  await env.check();
  const waiting = env.snapshot().direct_prerequisites[BEAD];

  env.context.code = 'user_typing';
  await env.check();
  env.context.code = '';
  await env.check();

  expect(waiting.slot).toBe(false);
  expect(new Set(env.reservations)).toEqual(new Set([waiting.reservation_id]));
  expect(env.topics).toEqual([71]);
});

test('W3 refuses an automatic wake when another session takes over', async () => {
  const env = directFixture();
  await env.pause();
  env.issue.metadata.session_ref += '; codex:someone-else@host';

  await env.check();

  expect(env.calls).not.toContain('resume');
  expect(env.row.state).toBe('cancelled');
});

test('W1 keeps a freeze through restart and refuses a different thaw key', async () => {
  const env = directFixture();
  await env.pause();
  await env.request({ operation: 'cancel', mode: 'freeze' });
  const restart = env.boot();
  restart.store.setAutoAdvance(env.root_dir, true);

  const foreign = await restart.request({
    operation: 'cancel',
    mode: 'thaw',
    request_id: 'another'
  });
  await restart.check();
  const thawed = await restart.request({ operation: 'cancel', mode: 'thaw' });

  expect(env.calls).not.toContain('resume');
  expect(foreign.outcome).toBe('conflict');
  expect(thawed.outcome).toBe('thawed');
});

test('W1 rejects a late registration after cancellation won the first write', async () => {
  const env = directFixture();

  const cancelled = await env.request({ operation: 'cancel', mode: 'cancel' });
  const restart = env.boot();
  const late = await restart.request(env.register);

  expect(cancelled.outcome).toBe('cancelled');
  expect(late.outcome).toBe('refused');
  expect(restart.snapshot().queue).toEqual([]);
});

test('W3 blocks delivery when a hold lands after reservation', async () => {
  const env = directFixture();
  await env.pause();
  env.context.hold_on_reserve = true;

  await env.check();

  expect(env.calls).not.toContain('resume');
  expect(env.row.state).toBe('cancelled');
});

test('W1 replays registration across restart and hides a mismatched request', async () => {
  const env = directFixture();
  await env.pause();
  const restarted = env.boot();

  const replay = await restarted.request(env.register);
  const stale = await restarted.request({
    operation: 'status',
    request_id: 'other'
  });

  expect(replay.outcome).toBe('existing');
  expect(stale.outcome).toBe('conflict');
  expect(stale).not.toHaveProperty('position');
  expect(stale).not.toHaveProperty('state');
  expect(
    restarted.snapshot().queue.length +
      restarted.snapshot().serial_lanes.flatMap((l) => l.entries).length
  ).toBe(1);
});

test.each(['claude', 'codex', 'agy'])(
  'C1/C2 reconciles one %s delivery with a private relay origin across restart',
  async (agent) => {
    const env = directFixture(agent);
    await env.pause();
    env.context.lose = true;
    const git = (/** @type {string[]} */ args) =>
      execFileSync('git', args, {
        cwd: env.root_dir,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null'
        }
      });
    git(['init', '-q']);
    const files = Array.from({ length: 14 }, (_, i) => 'file-' + i);
    for (const file of files) {
      fs.writeFileSync(path.join(env.root_dir, file), 'index-' + file);
    }
    git(['add', '--', ...files]);
    for (const file of files) {
      fs.appendFileSync(path.join(env.root_dir, file), 'changed');
    }
    files.push('unfinished');
    fs.writeFileSync(path.join(env.root_dir, 'unfinished'), 'uncommitted');
    const contents = () => [
      git(['ls-files', '--stage']),
      ...files.map((file) => fs.readFileSync(path.join(env.root_dir, file)))
    ];
    const before = contents();

    await Promise.all([env.check(), env.check()]);
    const restart = env.boot();
    await restart.check();
    const status = await restart.request({ operation: 'status' });

    expect(env.calls.filter((op) => op === 'resume')).toHaveLength(1);
    expect(env.calls).toContain('status');
    expect(status.state).toBe('delivered');
    expect(JSON.stringify(status)).not.toContain(SID);
    expect(contents()).toEqual(before);
    expect(env.topics).toEqual([71]);
    expect(restart.snapshot().attempts).toEqual({});
  }
);

test('W3 ends the round when a hold was undone before the scan saw it', async () => {
  const env = directFixture();
  await env.pause();
  env.context.undone_hold = true;

  await env.check();
  env.context.undone_hold = false;
  await env.check();

  expect(env.calls).not.toContain('resume');
  expect(env.snapshot().direct_prerequisites[BEAD].state).toBe('cancelled');
  expect(env.row.state).toBe('cancelled');
});

test('W3 refuses a claim when a hold was undone after delivery', async () => {
  const env = directFixture();
  await env.pause();
  await env.check();
  env.context.undone_hold = true;

  const result = await env.request(env.reserve());

  expect(result.outcome).toBe('refused');
  expect(env.row.state).toBe('cancelled');
});

test('W3 reads the history of an unchanged issue once across repeated wakes', async () => {
  const env = directFixture();
  Object.assign(env.issue, { updated_at: '2027-01-02T00:00:00Z' });
  await env.pause();
  env.context.code = 'busy';

  await env.check();
  await env.check();

  expect(env.reservations).toHaveLength(2);
  expect(env.context.history_reads).toBe(1);
});

test('W3 refuses a delivered reservation after a user hold and never revives it', async () => {
  const env = directFixture();
  await env.pause();
  await env.check();
  env.issue.metadata.awaiting_user = 'answer';

  const result = await env.request(env.reserve());
  delete env.issue.metadata.awaiting_user;
  await env.check();

  expect(result.outcome).toBe('refused');
  expect(env.snapshot().direct_prerequisites[BEAD].state).toBe('cancelled');
  expect(env.row.state).toBe('cancelled');
  expect(env.calls.filter((op) => op === 'resume')).toHaveLength(1);
});

test('W3 holds the serial lane after a replacement confirms a lost claim write', async () => {
  const env = directFixture();
  await env.pause();
  env.store.place(env.root_dir, {
    bead_id: BEAD,
    lane: 's1',
    expected_revision: env.snapshot().revision
  });
  env.row.session_id = '019f0327-4d2d-7f20-9c49-bda55c63e03d';
  await env.check();
  const claim = env.reserve();
  expect((await env.request(claim)).outcome).toBe('claiming');
  env.row.state = 'claiming';
  env.save();
  env.issue.status = 'in_progress';
  env.issue.metadata.session_ref += '; codex:' + env.row.session_id + '@host';
  const confirm = {
    ...claim,
    phase: 'confirm',
    readback: { status: 'in_progress', session_id: env.row.session_id }
  };

  await env.request(confirm);
  const restart = env.boot();
  const result = await restart.request(confirm);

  expect(result.outcome).toBe('claimed');
  expect(restart.snapshot().serial_lanes[0].entries).toEqual([]);
  expect(restart.snapshot().direct_prerequisites[BEAD].held_lane).toBe('s1');
  expect(
    (await restart.request({ ...claim, session_id: SID })).outcome
  ).not.toBe('claiming');
});

test('W3 cancels a pulled seat before an outstanding resume can take it', async () => {
  const env = directFixture();
  await env.pause();
  const pending = env.check();

  env.store.remove(env.root_dir, {
    bead_id: BEAD,
    expected_revision: env.snapshot().revision
  });
  await pending;
  await env.check();

  expect(env.calls).not.toContain('resume');
  expect(env.row.state).toBe('cancelled');
});

test('W4 persists a single attention notice across blocked recovery and restart', async () => {
  const env = directFixture();
  await env.pause();
  env.context.blocked = true;
  env.context.code = 'workspace_changed';

  await env.check();
  await env.boot().check();

  expect(env.notify).toHaveBeenCalledTimes(1);
  expect(env.calls.filter((op) => op === 'resume')).toHaveLength(1);
});

test('W2 repairs a missing open seat without waking an auto-disabled queue', async () => {
  const env = directFixture();
  env.issue.status = 'open';

  await env.check();
  await env.boot().check();

  expect(env.snapshot().direct_prerequisites[BEAD].recovered).toBe(true);
  expect(env.calls).not.toContain('resume');
});
test.each(['claude', 'codex', 'agy'])(
  'W4/W5 negotiates local restored closes for %s independently of Worker continuity',
  async (agent) => {
    const extension = {
      version: 1,
      agents: [agent],
      operations: ['inspect', 'close', 'status']
    };
    const capabilities = {
      ok: true,
      protocol: 1,
      operations: ['worker-restored'],
      worker_restored: extension
    };
    const hub = async () => capabilities;

    const supported = await deliveries.supportsRestoredWindow(hub, agent);
    extension.operations.pop();
    const partial = await deliveries.supportsRestoredWindow(hub, agent);

    expect([supported, partial]).toEqual([true, false]);
  }
);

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

/** @param {any} body */
function signedText(body) {
  return { ...body, binding: windowDigest(body) };
}

/** @param {string} [kind]
 * @param {boolean} [inactive]
 * @param {string} [body]
 * @param {string} [agent]
 */
function threadFixture(
  kind = 'instruction',
  inactive = false,
  body = ' free answer ',
  agent = 'codex'
) {
  vi.stubEnv('DISCORD_USER_ID', '123456789012345678');
  const base = fixture(agent);
  const workspace_id = workspaceSlug(ROOT);
  const boundary = {
    version: 1,
    workspace_id,
    root_dir: ROOT,
    state: 'active',
    epoch: 'epoch',
    hub_seq: 0,
    history_seq: 0,
    relay_connected: true,
    reconciled: true
  };
  const link = {
    attempt_id: ID,
    session_id: SID,
    agent,
    generation: 71,
    window_id: 'window'
  };
  const dir = hubAttemptDirectory(ROOT, ID);
  const late = kind === 'late_answer';
  const question = {
    key: 'question',
    action_key: 'action',
    turn: 't1',
    round: 1,
    fingerprint: 'a'.repeat(64),
    state: late ? 'closed_unanswered' : 'open',
    offset: 23
  };
  const answering = kind !== 'instruction';
  const pin = {
    event_id: 'event',
    question_id: question.key,
    question_state: question.state,
    fingerprint: question.fingerprint,
    choices: ['one', 'two']
  };
  const row = {
    ...base.inspect(),
    ...link,
    owner: [42, 77],
    socket: 'socket',
    pane: 'pane',
    terminal: 'terminal',
    turn: 't1',
    round: 1,
    phase: 'conversation',
    active: !inactive,
    ...(answering ? pin : {})
  };
  writeHubRecord(dir, 'control.json', row);
  if (inactive) {
    base.store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: {
        status: 'retry_wait',
        hub_phase: 'closed',
        repo: 'test/repo',
        target_base: 'main'
      }
    });
  }
  const { input_gen, ...target } = windowTarget(row).target;
  const text = {
    message_id: '71',
    sha256: createHash('sha256').update(body).digest('hex'),
    kind,
    seq: 1
  };
  const meta = {
    version: 1,
    source: 'discord',
    workspace_id,
    bead_id: BEAD,
    text
  };
  const ids = { guild_id: '1', thread_id: '77', user_id: '123456789012345678' };
  const answer_kind = body === 'two' ? 'option' : 'free';
  const ledger = /** @type {any} */ ({
    ...text,
    ...ids,
    ...link,
    root_dir: ROOT,
    workspace_id,
    bead_id: BEAD,
    epoch: 'epoch',
    issue: windowDigest([workspace_id, 'issue', BEAD]),
    reference: { kind: 'none', message_id: null },
    body,
    state: 'holding',
    socket: row.socket,
    terminal: target.terminal,
    target: {
      ...target,
      owner: [92, 1234],
      folder: row.worktree,
      transcript: '/workspace/log',
      file: [1, 2],
      opening_generation: 71
    },
    recoveries: [],
    cursor: null,
    send_id: null,
    ...(answering ? { event_id: pin.event_id, answer_kind, question } : {})
  });
  const reply = {
    root_dir: ROOT,
    ...link,
    ...ids,
    bead_id: BEAD,
    channel: 'discord',
    receipt: text.message_id,
    event_id: pin.event_id,
    text: body,
    answer_kind,
    key: question.key,
    action_key: question.action_key,
    kind,
    fingerprint: question.fingerprint,
    turn: question.turn,
    round: question.round,
    question_state: question.state
  };
  const event = {
    ...link,
    ...ids,
    id: pin.event_id,
    bead_id: BEAD,
    delivery_mode: 'discord_only',
    key: question.key,
    kind: 'question',
    action_key: question.action_key,
    question_state: question.state,
    reply_receipt: '71',
    reply_id: '71',
    reply_current: true,
    reply_channel: 'discord',
    reply_user_id: ids.user_id,
    reply_text_sha256: text.sha256,
    answer: 'waiting',
    reply: 'unknown'
  };
  const window_request = /** @type {any} */ ({ stage: 'reserving' });
  const hub = vi.fn(
    async (/** @type {string} */ op, /** @type {any} */ data) => {
      if (op === 'inspect') {
        return {
          ok: true,
          session_id: SID,
          agent,
          alive: 'alive',
          pane_id: 'pane',
          socket: 'socket',
          terminal: 'restored'
        };
      }
      if (op === 'status' && data.thread_text) {
        return { ok: true, version: 1, thread_text: structuredClone(ledger) };
      }
      if (op === 'status' && data.window_request) {
        return { ok: true, version: 1, window_request };
      }
      if (op === 'delivery-status') {
        return { ...boundary, ok: true, mode: 'discord_only', events: [event] };
      }
      if (op === 'get') {
        return {
          ok: true,
          event: {
            ...event,
            turn: row.turn,
            worker: {
              root_dir: ROOT,
              attempt_id: ID,
              bead_id: BEAD,
              action_key: 'action'
            },
            worker_fingerprint: question.fingerprint,
            reply_thread_text:
              event.reply_channel === 'discord' &&
              !Object.hasOwn(event, 'reply_decision'),
            offset: 23,
            source: { continuity: true, agent }
          }
        };
      }
      return base.hub(op, data);
    }
  );
  const feed = createHistoryFeed({ workspace_root: ROOT });
  const owner = createNoticeOwner({
    workspace_root: ROOT,
    feed,
    notifier: /** @type {any} */ ({})
  });
  owner.setBoundary(boundary);
  function boot() {
    const store = createQueueStore({
      humanWaitBlocked: () => human_wait.active
    });
    store.load(ROOT);
    const service = deliveries.createWorkerDelivery({
      root_dir: ROOT,
      store,
      feed,
      owner,
      hub
    });
    const worker = sessions.createWorkerSession({
      root_dir: ROOT,
      store,
      hub,
      windows: service.windows,
      authorize: base.authorize,
      quiescent: () => true
    });
    service.connect(worker.observe);
    service.windows.connectScheduler(
      () => false,
      () => {},
      async () => ({ repo: 'test/repo', base: 'main' })
    );
    return { service, store, worker };
  }
  const human_wait = { active: false };
  let active = boot();
  /** @param {'inspect'|'reserve'|'status'|'finish'} action
   * @param {any} request
   */
  const call = (action, request) =>
    active.service.windows.handle(action, { root_dir: ROOT, ...request });
  const lookup = () =>
    call(
      'inspect',
      signedText({
        ...meta,
        operation: 'lookup',
        text: { ...text, kind: ledger.hold ? kind : null }
      })
    );
  async function prepare() {
    const now = await lookup();
    ledger.hold = signedText({
      ...meta,
      ...link,
      ...(now.phase === 'starting'
        ? { session_id: null, generation: null }
        : {}),
      operation: 'hold',
      revision: now.revision || 'missing',
      request_id: windowDigest(['hold', '71'])
    });
    return now;
  }
  async function hold() {
    await prepare();
    const held = await call('reserve', ledger.hold);
    Object.assign(ledger, {
      state: 'queued',
      reservation: held.reservation,
      admission: answering ? 'checking' : null
    });
    return held;
  }
  async function send() {
    const now = await lookup();
    const req = signedText({
      ...meta,
      operation: 'send',
      receipt: '71',
      attempt_id: ledger.attempt_id,
      session_id: SID,
      revision: now.revision || 'missing',
      control: windowDigest(
        readHubRecord(
          hubAttemptDirectory(ROOT, ledger.attempt_id),
          'control.json',
          ledger.attempt_id
        )
      ),
      owner: ledger.target.owner,
      target: {
        ...target,
        pane: ledger.target.pane,
        terminal: ledger.target.terminal,
        input_gen
      },
      expires: Date.now() / 1000 + 30,
      inactive,
      request_id: 'b'.repeat(64),
      fingerprint: 'c'.repeat(64)
    });
    window_request.request = req;
    return call('reserve', req);
  }
  /** @param {string} result */
  const finish = (result) =>
    call('finish', { ...ledger.hold, reservation: ledger.reservation, result });
  return {
    base,
    dir,
    row,
    call,
    hub,
    event,
    ledger,
    reply,
    lookup,
    prepare,
    hold,
    send,
    window_request,
    finish,
    human_wait,
    get active() {
      return active;
    },
    restart() {
      active = boot();
    }
  };
}

test.each(['answer', 'late_answer'])(
  'W1 admits one Discord %s without typing it twice',
  async (kind) => {
    const w = threadFixture(kind);
    await w.hold();

    const answer = await w.active.service.reply(w.reply);
    w.restart();
    const status = await w.active.service.receiptStatus({
      root_dir: ROOT,
      event_id: 'event',
      channel: 'discord',
      receipt: '71'
    });
    w.ledger.admission = 'accepted';
    const reserved = await w.send();

    expect(answer).toEqual({
      event_id: 'event',
      channel: 'discord',
      receipt: '71',
      accepted: true
    });
    expect(status).toEqual(answer);
    expect(reserved.state).toBe('reserved');
    expect(w.base.operations).toEqual([]);
  }
);

test.each(['body', 'user_id', 'target', 'reservation'])(
  'W1 rejects a changed %s before answer admission',
  async (field) => {
    const w = threadFixture('answer', false, 'two');
    expect((await w.hold()).state).toBe('reserved');
    w.ledger[field] = 'changed';

    const result = await w.active.service.reply(w.reply);

    expect(result).toMatchObject({ accepted: false });
    expect(w.base.operations).toEqual([]);
  }
);

test('W1 rechecks a paused option when the original question changes', async () => {
  const w = threadFixture('answer', false, 'two');
  writeHubRecord(w.dir, 'control.json', {
    ...w.row,
    paused: true,
    phase: 'paused'
  });
  await w.hold();
  const answer = await w.active.service.reply(w.reply);
  w.ledger.admission = 'accepted';

  const paused = await w.send();
  writeHubRecord(w.dir, 'control.json', {
    ...w.row,
    choices: ['one', 'three']
  });
  const changed = await w.send();

  expect(answer).toMatchObject({ accepted: true });
  expect([paused.state, changed.state]).not.toContain('reserved');
  expect(w.base.operations).toEqual([]);
});

test('W2 excludes same-issue starts across a hold restart while letting another issue run', async () => {
  const w = threadFixture('instruction', true);
  const held = await w.hold();
  w.restart();
  const { store, service } = w.active;
  /** @param {string} bead_id */
  const start = (bead_id) =>
    store.appendAttempt(ROOT, {
      expected_revision: store.snapshot(ROOT).revision,
      attempt: { attempt_id: bead_id + '-new', bead_id, status: 'running' }
    });

  const read = await w.call('status', w.ledger.hold);
  const same = start(BEAD);
  const other = start('UI-2');

  expect(held.state).toBe('reserved');
  expect(read).toEqual(held);
  expect(service.windows.blocked({ attempt_id: ID })).toBe(false);
  expect([same.ok, other.ok]).toEqual([false, true]);
  expect(JSON.stringify(store.snapshot(ROOT))).not.toContain(w.ledger.body);
});

test.each(['refused', 'superseded'])(
  'W2 releases a recovered instruction retired before send as %s',
  async (result) => {
    const w = threadFixture();
    await w.hold();
    Object.assign(w.ledger, {
      attempt_id: 'UI-1-next',
      window_id: 'next',
      generation: 72,
      recoveries: ['UI-1-next'],
      terminal: 'next-tty',
      target: { ...w.ledger.target, owner: [93, 1235], terminal: 'next-tty' },
      state: 'refused',
      reason: result === 'superseded' ? 'unlinked' : 'closed',
      body: null
    });

    const settled = await w.finish(result);
    w.restart();

    expect(settled.state).toBe('finished');
    expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(false);
  }
);

test('W2 rebinds an unattempted instruction after a matching leaf recovery', async () => {
  const w = threadFixture();
  writeHubRecord(w.dir, 'control.json', { ...w.row, state: 'limited' });
  await w.hold();
  const id = 'UI-1-next';
  writeHubRecord(w.dir, 'control.json', {
    ...w.row,
    active: false,
    phase: 'closed',
    close_reason: 'unsupported',
    last_request: {
      operation: 'close',
      outcome: 'completed',
      reason: 'unsupported',
      recovery: { kind: 'leaf_limit_recovered', q: 'question', launch: 'old' }
    }
  });
  const store = w.active.store;
  store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: {
      status: 'paused',
      hub_phase: 'closed',
      cause: 'provider_outage:usage_limit'
    }
  });
  const prior = store.snapshot(ROOT).attempts[ID];
  const appended = store.appendAttempt(ROOT, {
    expected_revision: store.snapshot(ROOT).revision,
    attempt: {
      ...prior,
      attempt_id: id,
      status: 'running',
      hub_phase: 'live',
      cause: null,
      resumed_from: ID,
      started_at: Date.now(),
      auto_resume_kind: 'provider_outage'
    }
  });
  const dir = hubAttemptDirectory(ROOT, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const next = {
    ...w.row,
    attempt_id: id,
    window_id: 'next',
    generation: 72,
    terminal: 'next-tty',
    owner: [93, 1235]
  };
  writeHubRecord(dir, 'control.json', next);
  w.restart();

  const lookup = await w.lookup();
  const blocked = await w.send();
  Object.assign(w.ledger, {
    attempt_id: id,
    window_id: 'next',
    generation: 72,
    recoveries: [id],
    terminal: 'next-tty',
    target: {
      ...w.ledger.target,
      owner: next.owner,
      terminal: 'next-tty',
      opening_generation: 72
    }
  });
  const reserved = await w.send();
  w.restart();

  expect(appended.ok).toBe(true);
  expect(lookup.recovery).toMatchObject({
    id,
    from: { attempt_id: ID },
    to: { attempt_id: id }
  });
  expect(blocked.state).not.toBe('reserved');
  expect(reserved.state).toBe('reserved');
  expect((await w.lookup()).recovery).toBeUndefined();
  expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(true);
});

test('W4 keeps one free reply for the original question on explicit resume', async () => {
  const w = threadFixture('answer');
  writeHubRecord(w.dir, 'control.json', {
    ...w.row,
    phase: 'paused',
    paused: true,
    entered_question: 'question'
  });
  Object.assign(w.base.current, {
    dialog: 'ordinary',
    question_id: 'question',
    event_id: 'event',
    question_state: 'open',
    fingerprint: w.row.fingerprint,
    choices: w.row.choices
  });
  await w.hold();
  const first = await w.active.service.reply(w.reply);
  w.ledger.admission = 'accepted';
  w.restart();

  const other = await w.active.worker.observe(ID, {
    decision: {
      question_id: 'question',
      event_id: 'event',
      channel: 'telegram',
      choice: 'two'
    }
  });
  const resumed = await w.active.worker.observe(ID, { resume: true });
  const sent = await w.send();

  expect(first).toMatchObject({ accepted: true });
  expect(other.ok).toBe(false);
  expect(resumed.ok).toBe(true);
  expect(sent.state).toBe('reserved');
  expect(w.base.operations).not.toContain('answer');
});

test('W4 isolates a damaged thread reservation from unrelated starts', async () => {
  const w = threadFixture();
  await w.hold();
  const folder = path.join(workspaceStateDir(ROOT), 'thread-text');
  const file = path.join(folder, fs.readdirSync(folder)[0]);
  const saved = fs.readFileSync(file, 'utf8');

  fs.writeFileSync(file, '{');
  w.restart();

  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
  expect(saved).not.toContain(w.ledger.body);
  expect(saved).not.toContain(w.ledger.user_id);
  expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(true);
  expect(w.active.store.launchBlocked(ROOT, 'UI-2')).toBe(false);
});

test('W4 lets a prior restored close win over a hold', async () => {
  const w = threadFixture('instruction', true);
  await w.prepare();
  writeHubRecord(w.dir, 'restored-close.json', {
    attempt_id: ID,
    state: 'pending'
  });

  const result = await w.call('reserve', w.ledger.hold);

  expect(result.state).toBe('busy');
  expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(false);
});

/** @param {ReturnType<typeof threadFixture>} w */
async function deliverInstruction(w) {
  await w.hold();
  const send = await w.send();
  expect(send.state).toBe('reserved');
  const { request } = w.window_request;
  Object.assign(w.ledger, {
    state: 'delivered',
    send_id: request.request_id,
    cursor: 90,
    body: null
  });
  Object.assign(w.window_request, {
    stage: 'finishing',
    result: { status: 'done' },
    reservation: send.reservation
  });
  const short = await w.call('finish', {
    ...request,
    result: w.window_request.result,
    reservation: send.reservation
  });
  expect(short.state).toBe('finished');
  expect((await w.finish('delivered')).state).toBe('finished');
}

test.each([
  { inactive: true, status: 'waiting', wait: 'prerequisite' },
  { inactive: true, status: 'paused', wait: 'authority' },
  { inactive: true, status: 'retry_wait', wait: 'review' },
  { inactive: false, status: 'running', wait: 'authority' },
  { inactive: false, status: 'running', wait: 'user' },
  { inactive: false, status: 'running', wait: 'pr' },
  { inactive: false, status: 'running', wait: 'deployment' },
  { inactive: false, status: 'done', wait: 'prerequisite' }
])(
  'W2 delivers without changing $status or $wait (inactive $inactive)',
  async ({ inactive, status, wait }) => {
    const w = threadFixture('instruction', inactive);
    const row = {
      ...w.row,
      phase: inactive ? 'closed' : 'waiting',
      wait,
      authorized: false,
      slot: null
    };
    writeHubRecord(w.dir, 'control.json', row);
    w.active.store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: {
        status,
        ...(status === 'paused' ? { cause: 'manual_wait' } : {})
      }
    });

    const result = await w.lookup();
    await deliverInstruction(w);

    expect(result.wait).toBeNull();
    expect(w.base.inspect()).toEqual(row);
    expect(w.active.store.readAttempt(ROOT, BEAD, ID)?.status).toBe(status);
  }
);

test.each([
  { inactive: false, patch: { paused: true }, reason: 'paused' },
  { inactive: true, patch: { paused: true }, reason: 'paused' },
  { inactive: false, patch: { state: 'limited' }, reason: 'limit' },
  { inactive: true, patch: { state: 'limited' }, reason: 'limit' },
  { inactive: false, patch: { wait: 'prerequisite' }, reason: 'hold' },
  { inactive: false, patch: { disposition: 'hold' }, reason: 'hold' },
  { inactive: false, patch: { shared_operation: true }, reason: 'review' }
])(
  'W2 holds $patch for $reason (inactive $inactive)',
  async ({ inactive, patch, reason }) => {
    const w = threadFixture('instruction', inactive);
    writeHubRecord(w.dir, 'control.json', { ...w.row, ...patch });
    await w.hold();

    const result = await w.lookup();
    const send = await w.send();

    expect(result.wait).toBe(reason);
    expect(send.state).not.toBe('reserved');
    expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(true);
  }
);

test.each(['queued', 'reserved'])(
  'late delivery defers settlement while a %s instruction survives restart',
  async (stage) => {
    const w = threadFixture('instruction', true);
    const retry = {
      cause: 'network',
      attempts: 1,
      max: 3,
      origin_attempt_id: ID,
      next_at: 500
    };
    w.active.store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: { retry, quickfix_lane: true }
    });
    w.active.store.restoreRetryLineage(ROOT, { attempt_id: ID, at: 500 });
    const { lineages } = w.active.store.snapshot(ROOT);
    await w.hold();
    if (stage === 'reserved') {
      expect((await w.send()).state).toBe('reserved');
    }
    w.restart();
    const { store, service } = w.active;
    const settle = vi.fn();
    const sha = 'a'.repeat(40);
    const scheduler = createScheduler(
      /** @type {any} */ ({
        store,
        workerDelivery: service,
        now: () => 1000,
        interactiveLauncher: {
          listPanesExtended: async () => ({ ok: true, rows: [] })
        },
        bd: {
          readIssue: async () => ({
            id: BEAD,
            status: 'resolved',
            metadata: { route: 'quick_fix', impl_review: 'codex@' + sha }
          }),
          snapshotBead: async () => ({ repo: 'test/repo', target_base: 'main' })
        },
        quickfixLanding: {
          observeLateDelivery: async () => ({ sha, target: null }),
          settle
        }
      })
    );

    await scheduler.retryNow(ROOT, BEAD);

    const after = store.snapshot(ROOT);
    expect(after.lineages).toEqual(lineages);
    expect(after.attempts[ID].late_delivery).toBeUndefined();
    expect(settle).not.toHaveBeenCalled();
    expect(w.base.operations).toEqual([]);
  }
);

test.each([true, false])(
  'W2 respects a human wait even after a status change (inactive %s)',
  async (inactive) => {
    const w = threadFixture('instruction', inactive);
    await w.hold();
    w.human_wait.active = true;

    const result = await w.lookup();
    const send = await w.send();

    expect(result.wait).toBe('hold');
    expect(send.state).not.toBe('reserved');
    expect(w.active.service.windows.textHeld(BEAD)).toBe(true);
  }
);

test.each([
  { initial: 'running', turn: 't1', cursor: 89, held: true },
  { initial: 'running', turn: 't1', cursor: 90, held: true },
  { initial: 'running', turn: 't1', cursor: 91, held: false },
  { initial: 'idle', turn: 't1', cursor: 91, held: true },
  { initial: 'idle', turn: 't2', cursor: 91, held: false }
])(
  'W3 checks $initial delivery against idle $turn at $cursor before allowing completion',
  async ({ initial, turn, cursor, held }) => {
    const w = threadFixture();
    writeHubRecord(w.dir, 'control.json', {
      ...w.row,
      state: initial,
      cursor: 75
    });
    await deliverInstruction(w);
    w.restart();
    const { windows } = w.active.service;
    Object.assign(w.base.current, { turn, cursor, state: 'idle' });

    await w.active.worker.observe(ID);

    expect(windows.textHeld({ bead_id: BEAD }, 'close')).toBe(held);
    expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(held);
    if (!held) {
      const result = await w.active.worker.observe(ID, { close: 'completed' });
      expect(result.closed).toBe(true);
      expect(w.base.operations).toEqual(['close']);
    }
  }
);

test.each([
  { initial: 'idle', turn: 't2', cursor: 91, held: false },
  { initial: 'running', turn: 't1', cursor: 91, held: false },
  { initial: 'running', turn: 't1', cursor: 90, held: true },
  { initial: 'idle', turn: 't1', cursor: 91, held: true }
])(
  'W2 gates Claude account switching after $initial delivery at a limit on $turn at $cursor',
  async ({ initial, turn, cursor, held }) => {
    const w = threadFixture('instruction', false, 'continue', 'claude');
    writeHubRecord(w.dir, 'control.json', {
      ...w.row,
      phase: 'work',
      state: initial,
      cursor: 75
    });
    await deliverInstruction(w);
    w.restart();
    Object.assign(w.base.current, {
      turn,
      cursor,
      state: 'limited',
      limit: { source: 'rejected', reset_at: null }
    });

    const result = await w.active.worker.observe(ID);
    const { store, service } = w.active;
    const blocked = service.windows.textHeld(w.row, 'limit');
    writeHubRecord(w.dir, 'control.json', {
      ...w.base.inspect(),
      active: false,
      phase: 'closed',
      last_request: {
        operation: 'close',
        outcome: 'completed',
        reason: 'account_changed'
      }
    });
    store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: {
        status: 'paused',
        hub_phase: 'closed',
        cause: 'provider_outage:usage_limit'
      }
    });
    const queue = store.snapshot(ROOT);
    const switched = store.appendAttempt(ROOT, {
      expected_revision: queue.revision,
      attempt: {
        ...queue.attempts[ID],
        attempt_id: 'UI-1-switched',
        status: 'running',
        hub_phase: 'live',
        cause: null,
        resumed_from: ID,
        claude_account: 'second',
        auto_resume_kind: 'account_switch'
      }
    });

    expect(result.limited).toBeDefined();
    expect(blocked).toBe(held);
    expect(switched.ok).toBe(!held);
  }
);

test('W3 keeps inactive input queued when its publication baseline is unreadable', async () => {
  const w = threadFixture('instruction', true);
  w.active.service.windows.connectScheduler(
    () => false,
    () => {},
    async () => null
  );
  await w.hold();

  await expect(w.send()).rejects.toThrow('thread_baseline_unavailable');

  expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(true);
  expect(w.active.service.windows.blocked({ attempt_id: ID })).toBe(false);
});

test.each([
  ['fails', async () => Promise.reject(new Error('offline'))],
  ['hangs', () => new Promise(() => {})]
])(
  'W4 still reaches a live attempt when its publication baseline %s',
  async (_outcome, baseline) => {
    const w = threadFixture();
    w.active.service.windows.connectScheduler(
      () => false,
      () => {},
      baseline
    );
    await w.hold();

    const sent = await w.send();

    expect(sent.state).toBe('reserved');
  }
);

test('W3 keeps an inactive attempt occupied through unknown and confirmed input', async () => {
  const w = threadFixture('instruction', true);
  await w.hold();
  const send = await w.send();
  const { request } = w.window_request;
  Object.assign(w.ledger, {
    send_id: request.request_id,
    state: 'unknown',
    cursor: 99
  });
  Object.assign(w.window_request, {
    stage: 'finishing',
    result: { status: 'uncertain' },
    reservation: send.reservation
  });

  const short = await w.call('finish', {
    ...request,
    reservation: send.reservation,
    result: w.window_request.result
  });
  w.restart();
  const pending = await w.finish('unknown');
  Object.assign(w.ledger, { state: 'delivered', body: null });
  const final = await w.finish('delivered');
  w.restart();

  expect([
    short.state,
    pending.state,
    final.state,
    (await w.finish('delivered')).state
  ]).toEqual(Array(4).fill('finished'));
  expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(true);
  expect(w.active.service.windows.blocked({ attempt_id: ID })).toBe(false);
  expect((await w.send()).state).not.toBe('reserved');
});

test('W4 keeps a refused receipt after releasing only its issue', async () => {
  const w = threadFixture();
  await w.hold();
  Object.assign(w.ledger, { state: 'refused', body: null });

  const refused = await w.finish('refused');
  w.restart();
  const replay = await w.call('reserve', w.ledger.hold);

  expect(refused.state).toBe('finished');
  expect(replay.state).toBe('refused');
  expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(false);
});

/** @param {boolean} [starting]
 * @param {boolean} [plan] */
async function dialogFixture(starting = false, plan = false) {
  const w = threadFixture(plan ? 'answer' : 'instruction');
  const row = w.row;
  const fp = 'd'.repeat(64);
  Object.assign(
    row,
    starting
      ? {
          phase: 'starting',
          session_id: null,
          generation: null,
          manual_trust: fp,
          launch_owner: [41, 76],
          turn: null
        }
      : plan
        ? { choices: ['yes', 'no'] }
        : {
            phase: 'work',
            permission: {
              event_id: 'event',
              key: 'call',
              fingerprint: 'a'.repeat(64)
            }
          }
  );
  writeHubRecord(w.dir, 'control.json', row);
  if (starting) {
    w.active.store.updateAttempt(ROOT, {
      attempt_id: ID,
      patch: { session_id: null }
    });
  }
  const link = {
    attempt_id: ID,
    session_id: row.session_id,
    agent: 'codex',
    generation: row.generation,
    window_id: 'window'
  };
  const kind = starting ? 'trust' : plan ? 'plan' : 'permission';
  const decision = {
    kind,
    click_id: '100',
    choice: starting ? 'trust' : plan ? 'approve' : 'allow_once',
    fingerprint: fp
  };
  const query = {
    version: 1,
    workspace_id: workspaceSlug(ROOT),
    bead_id: BEAD,
    source: 'discord',
    operation: 'dialog',
    event_id: 'event',
    kind,
    ...link
  };
  const data = /** @type {any} */ ({
    root_dir: ROOT,
    channel: 'discord',
    workspace_id: query.workspace_id,
    bead_id: BEAD,
    event_id: 'event',
    ...link,
    guild_id: '1',
    thread_id: '77',
    message_id: '42',
    user_id: w.reply.user_id,
    key: starting ? 'startup:' + fp : plan ? w.reply.key : 'call',
    action_key: 'action',
    decision
  });
  const event = /** @type {any} */ (w.event);
  Object.assign(event, link, {
    kind: plan ? 'question' : kind,
    key: data.key,
    discord: 'sent',
    discord_id: '42',
    reply_id: '100',
    reply_receipt: '100',
    reply_decision: structuredClone(decision),
    thread_state: 'linked',
    ...(starting ? { worker_startup: fp } : {})
  });
  const inspect = () => w.call('inspect', signedText(query));
  const now = await inspect();
  const target = /** @type {any} */ (windowTarget(row, 'answer'));
  delete target.root_dir;
  delete target.binding;
  Object.assign(target.target, {
    terminal: row.terminal,
    pgid: 42,
    start: '77'
  });
  const req = signedText({
    ...target,
    session_id: row.session_id,
    owner: row.owner,
    decision,
    receipt: '100',
    request_id: 'f'.repeat(64),
    fingerprint: fp,
    source: 'discord',
    revision: now.revision,
    inactive: false,
    expires: Date.now() / 1000 + 30
  });
  w.window_request.request = req;
  event.reply_proof = {
    guild_id: '1',
    thread_id: '77',
    message_id: '42',
    epoch: 'epoch',
    phase: row.phase,
    revision: now.revision,
    turn: row.turn,
    round: 1,
    agent: 'codex',
    choices: [decision.choice, starting ? 'exit' : 'deny'].map((id) => ({
      id,
      effect: id,
      label: id,
      takes_text: false
    })),
    target: starting
      ? windowDigest({
          ...req.target,
          owner: row.owner,
          launch_owner: row.launch_owner,
          folder: row.worktree
        })
      : fp,
    input_gen: '3',
    cursor: starting ? null : 80,
    file: starting ? null : [1, 2],
    control: windowDigest(row)
  };
  return { w, now, data, event, req, inspect, query };
}

test('W5 admits one work permission click across competing decisions and restart', async () => {
  const { w, data, now, req } = await dialogFixture();
  const other = {
    ...data,
    decision: { ...data.decision, click_id: '101', choice: 'deny' }
  };
  const status = {
    root_dir: ROOT,
    event_id: 'event',
    channel: 'discord',
    click_id: '100'
  };
  const accepted = {
    event_id: 'event',
    channel: 'discord',
    click_id: '100',
    accepted: true
  };

  const answers = await Promise.all([
    w.active.service.reply(data),
    w.active.service.reply(other)
  ]);
  w.restart();
  const duplicate = await w.active.service.reply(data);
  const held = await w.call('reserve', req);
  Object.assign(w.window_request, {
    stage: 'reserved',
    reservation: held.reservation
  });

  expect(now).toMatchObject({
    state: 'active',
    phase: 'work',
    wait: null,
    busy: false,
    request_id: null
  });
  expect(answers).toEqual([
    accepted,
    { ...accepted, click_id: '101', accepted: false }
  ]);
  expect(duplicate).toEqual(accepted);
  expect(await w.active.service.receiptStatus(status)).toEqual(accepted);
  expect(held.state).toBe('reserved');
  expect((await w.call('status', req)).reservation).toBe(held.reservation);
  expect(w.base.inspect()).toEqual(w.row);
  expect(w.base.operations).toEqual([]);
});

test.each([
  'user_id',
  'guild_id',
  'message_id',
  'generation',
  'fingerprint',
  'choice',
  'control',
  'input_gen'
])(
  'W5 rejects a changed %s and leaves the real click available',
  async (field) => {
    const { w, data, event, req } = await dialogFixture();
    const bad = structuredClone(data);
    if (field === 'fingerprint' || field === 'choice') {
      bad.decision[field] = field === 'choice' ? 'deny' : 'e'.repeat(64);
    } else if (field === 'control' || field === 'input_gen') {
      event.reply_proof[field] = field === 'control' ? 'e'.repeat(64) : null;
    } else {
      bad[field] = field === 'generation' ? 72 : '99';
    }

    const denied = await w.active.service.reply(bad);
    Object.assign(event.reply_proof, { control: req.control, input_gen: '3' });
    const genuine = await w.active.service.reply(data);

    expect(denied?.accepted).toBe(false);
    expect(genuine?.accepted).toBe(true);
  }
);

test('W5 refuses a label, a stale button and a paused decision without queuing any answer', async () => {
  const { w, inspect, data, query } = await dialogFixture();
  writeHubRecord(w.dir, 'control.json', {
    ...w.row,
    phase: 'paused',
    paused: true
  });

  const paused = await inspect();
  const stale = await w.call(
    'inspect',
    signedText({ ...query, generation: 70 })
  );
  const results = await Promise.all([
    w.active.service.reply(data),
    w.active.service.reply({ ...data, text: 'allow_once' }),
    w.active.service.reply({ ...data, channel: 'telegram' })
  ]);

  expect(paused.wait).toBe('paused');
  expect(stale.state).toBe('refused');
  expect(results.every((result) => result?.accepted === false)).toBe(true);
  expect(w.base.inspect().decision).toBeUndefined();
});

test('W5 frees a refused button reservation and retains its click receipt', async () => {
  const { w, data, req } = await dialogFixture();
  const accepted = await w.active.service.reply(data);
  const { reservation } = await w.call('reserve', req);
  const result = { status: 'refused' };
  Object.assign(w.window_request, { stage: 'finishing', result, reservation });

  const finished = await w.call('finish', { ...req, reservation, result });
  w.restart();

  expect(finished.state).toBe('finished');
  expect(w.active.service.windows.answerHeld(data)).toBe(false);
  expect(await w.active.service.reply(data)).toEqual(accepted);
});

test('W5 accepts a paused Telegram answer that replaced a refused click before recovery', async () => {
  const { w, data, event } = await dialogFixture(false, true);
  expect((await w.active.service.reply(data))?.accepted).toBe(true);
  w.restart();
  Object.assign(w.base.current, {
    question_id: w.row.question_id,
    question_state: w.row.question_state,
    choices: w.row.choices,
    event_id: w.row.event_id,
    fingerprint: w.row.fingerprint,
    dialog: 'ordinary'
  });
  writeHubRecord(w.dir, 'control.json', {
    ...w.row,
    paused: true,
    phase: 'paused'
  });
  delete event.reply_decision;
  delete event.reply_proof;
  Object.assign(event, {
    reply_channel: 'telegram',
    reply_receipt: 'callback-7',
    reply_id: null,
    reply_user_id: null,
    reply_text_sha256: createHash('sha256').update('yes').digest('hex')
  });

  const answer = await w.active.service.reply({
    root_dir: ROOT,
    attempt_id: ID,
    session_id: SID,
    bead_id: BEAD,
    event_id: data.event_id,
    action_key: data.action_key,
    window_id: data.window_id,
    generation: data.generation,
    question_state: 'open',
    channel: 'telegram',
    receipt: event.reply_receipt,
    key: data.key,
    text: 'yes'
  });

  expect(answer?.accepted).toBe(true);
  expect(w.base.inspect().decision?.receipt).toBe('callback-7');
});

test('W5 keeps an uncertain seat until the hub confirms non-input, then admits a fresh click', async () => {
  const { w, inspect, data, event } = await dialogFixture();
  await w.active.service.reply(data);
  w.restart();

  const busy = await inspect();
  event.reply = 'refused';
  const free = await inspect();
  const decision = { ...data.decision, choice: 'deny', click_id: '101' };
  Object.assign(event, {
    reply: 'unknown',
    reply_decision: decision,
    reply_id: '101',
    reply_receipt: '101'
  });
  const second = await w.active.service.reply({ ...data, decision });

  expect([busy.busy, free.busy, second?.accepted]).toEqual([true, false, true]);
});

test('W5 admits the current human conversation only while its matching pane is live', async () => {
  const { w, inspect, data } = await dialogFixture();
  const { store } = w.active;
  const record = /** @type {any} */ ({
    kind: 'session_lane',
    source: 'attempt',
    provider: 'codex',
    attempt_id: ID,
    bead_id: BEAD,
    session_id: SID,
    state: 'live',
    pane_id: 'pane',
    cwd: w.row.worktree,
    tmux_session: 's',
    tmux_window: BEAD,
    launched_at: 10
  });
  store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { continuity: undefined, exec: 'session' }
  });
  store.recordInteractiveSession(ROOT, record);
  Object.assign(w.row, {
    phase: 'conversation',
    slot: null,
    authorized: false
  });
  writeHubRecord(w.dir, 'control.json', w.row);
  const fallback = w.hub.getMockImplementation();
  w.hub.mockImplementation(async (op, body) => {
    const result = /** @type {any} */ (await fallback?.(op, body));
    if (op === 'get') {
      result.event.source.continuity = false;
    }
    return result;
  });

  const active = await inspect();
  store.updateInteractiveSession(ROOT, BEAD + ':session_lane', {
    settled_at: 15
  });
  const stale = await inspect();

  expect(active).toMatchObject({
    state: 'active',
    session_id: data.session_id,
    phase: 'conversation'
  });
  expect(stale.state).toBe('refused');
});

test.each(['lost', 'late'])(
  'W5 refuses a %s click for good once the hub asks about it',
  async (arrival) => {
    const { w, data } = await dialogFixture();
    const status = {
      root_dir: ROOT,
      event_id: 'event',
      channel: 'discord',
      click_id: '100'
    };
    const refused = {
      event_id: 'event',
      channel: 'discord',
      click_id: '100',
      accepted: false
    };

    const asked = await w.active.service.receiptStatus(status);
    w.restart();
    const again =
      arrival === 'late'
        ? await w.active.service.reply(data)
        : await w.active.service.receiptStatus(status);

    expect([asked, again]).toEqual([refused, refused]);
  }
);

test('W5 knows nothing of a click the hub does not hold', async () => {
  const { w } = await dialogFixture();

  const status = await w.active.service.receiptStatus({
    root_dir: ROOT,
    event_id: 'event',
    channel: 'discord',
    click_id: '101'
  });

  expect(status).toBeNull();
});

test('W4 refuses an answer for good once the hub asks about its lost admission', async () => {
  const w = threadFixture('answer');
  await w.hold();

  const status = await w.active.service.receiptStatus({
    root_dir: ROOT,
    event_id: 'event',
    channel: 'discord',
    receipt: '71'
  });
  w.restart();
  const late = await w.active.service.reply(w.reply);

  expect(status).toMatchObject({ receipt: '71', accepted: false });
  expect(late).toMatchObject({ receipt: '71', accepted: false });
});

/** @param {string[]} kinds
 * @param {number[]|null} owner
 * @param {string} [agent]
 */
function humanWindow(kinds, owner, agent = 'claude') {
  const w = fixture(agent, true);
  const generation = agent === 'claude' ? 77 : 2;
  w.store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { continuity: undefined, exec: 'session' }
  });
  const dir = hubAttemptDirectory(ROOT, ID);
  const cwd = w.inspect().worktree;
  fs.rmSync(path.join(dir, 'control.json'));
  const place = { pane_id: 'pane', terminal: 'tty' };
  const hub = async (/** @type {string} */ op) => {
    if (op === 'find') {
      return { ok: true, window_id: 'opening' };
    }
    if (op === 'lookup') {
      return {
        ok: true,
        event: {
          window_id: 'opening',
          kind: 'opened',
          session_id: SID,
          generation,
          worker: { root_dir: ROOT, bead_id: BEAD, attempt_id: ID },
          source: { agent, cwd, ...place }
        }
      };
    }
    return {
      ok: true,
      session_id: SID,
      alive: 'alive',
      agent,
      socket: 'socket',
      generation,
      generation_source: agent === 'claude' ? 'process_start' : 'manifest',
      ...place
    };
  };
  const record = () => readHubRecord(dir, 'control.json', ID);
  const markAttempt = vi.fn(async () => !!record());
  const session = sessions.createWorkerSession({
    root_dir: ROOT,
    store: w.store,
    hub,
    authorize: w.authorize,
    dialogKinds: async () => kinds,
    markAttempt,
    runner: () => owner
  });
  return {
    record,
    markAttempt,
    observe: () =>
      session.observeDialog(
        /** @type {any} */ ({
          kind: 'session_lane',
          provider: agent,
          attempt_id: ID,
          bead_id: BEAD,
          session_id: SID,
          cwd,
          pane_id: 'pane'
        }),
        () => true,
        async () => ({
          pane: 'pane',
          socket: 'socket',
          terminal: 'tty',
          owner: [41, 70]
        }),
        null
      )
  };
}

test.each(['claude', 'codex', 'agy'])(
  'W5 marks a human %s pane only after saving the runner and opening generation',
  async (agent) => {
    const w = humanWindow(['permission'], [42, 77], agent);

    await w.observe();
    await w.observe();

    expect(w.markAttempt).toHaveBeenCalledExactlyOnceWith('pane', ID);
    expect(w.record()).toMatchObject({
      phase: 'conversation',
      owner: [42, 77],
      generation: agent === 'claude' ? 77 : 2,
      window_id: 'opening',
      authorized: false
    });
  }
);

test('W5 retries a missing pane marker after dropping its new control record', async () => {
  const w = humanWindow(['permission'], [42, 77]);
  w.markAttempt.mockResolvedValueOnce(false);

  await w.observe();
  const failed = w.record();
  await w.observe();

  expect(failed).toBeNull();
  expect(w.record()?.owner).toEqual([42, 77]);
});

test.each([
  ['buttons are unsupported', [], [42, 77]],
  ['the process start disagrees', ['permission'], [42, 78]],
  ['its runner is unclear', ['permission'], null]
])(
  'W5 leaves a human conversation without a record when %s',
  async (_reason, kinds, owner) => {
    const w = humanWindow(kinds, owner);

    await w.observe();

    expect(w.record()).toBeNull();
    expect(w.markAttempt).not.toHaveBeenCalled();
  }
);

test('W6 leaves the opening untouched when folder trust has no button', async () => {
  const w = fixture('codex');
  const before = w.inspect();
  const session = sessions.createWorkerSession({
    root_dir: ROOT,
    store: w.store,
    hub: async () => {
      throw new Error('unexpected operation');
    },
    authorize: w.authorize,
    dialogKinds: async () => ['permission']
  });

  const event = await session.observeDialog(
    /** @type {any} */ ({
      kind: 'session_lane',
      provider: 'codex',
      attempt_id: ID,
      bead_id: BEAD,
      cwd: before.worktree,
      pane_id: 'pane'
    }),
    () => true,
    async () => null,
    'fp'
  );

  expect(event).toBeNull();
  expect(w.inspect()).toEqual(before);
});

test('W5 rejects a restored generation carrying an earlier permission', async () => {
  const { w, query, data } = await dialogFixture();
  writeHubRecord(w.dir, 'control.json', {
    ...w.row,
    generation: 72,
    owner: [93, 1235]
  });

  const previous = await w.call('inspect', signedText(query));
  const replay = await w.active.service.reply(data);

  expect(previous.state).toBe('refused');
  expect(replay?.accepted).toBe(false);
});

test('W6 binds trust to an opening with no invented session or question', async () => {
  const { w, now, data, req } = await dialogFixture(true);

  const response = await w.active.service.reply(data);
  const held = await w.call('reserve', req);

  expect(now).toMatchObject({
    state: 'active',
    phase: 'starting',
    session_id: null,
    generation: null
  });
  expect(response?.accepted).toBe(true);
  expect(held.state).toBe('reserved');
  expect(w.base.inspect().question_id).toBeFalsy();
});

test('W6 publishes the manual opening once per observation and drops trust when its foreground changes', async () => {
  const w = fixture('codex');
  const record = /** @type {any} */ ({
    kind: 'session_lane',
    provider: 'codex',
    attempt_id: ID,
    bead_id: BEAD,
    cwd: w.inspect().worktree,
    pane_id: 'pane'
  });
  const target = {
    pane: 'pane',
    socket: 'socket',
    terminal: 'tty',
    owner: [12, 34]
  };
  const opening = {
    window_id: 'opening',
    kind: 'opened',
    session_id: null,
    generation: null,
    worker: { root_dir: ROOT, bead_id: BEAD, attempt_id: ID },
    source: {
      agent: 'codex',
      pane_id: 'pane',
      terminal: 'tty',
      cwd: record.cwd,
      continuity: true,
      launch_owner: [10, 30]
    }
  };
  const hub = vi.fn(
    async (/** @type {string} */ op, /** @type {any} */ data) => {
      if (op === 'find') {
        return { ok: true, window_id: 'opening' };
      }
      if (op === 'lookup') {
        return { ok: true, event: opening };
      }
      if (
        op === 'observe' &&
        data.opening_id === 'opening' &&
        data.startup_fingerprint === 'fp'
      ) {
        return {
          ok: true,
          outcome: 'completed',
          current: {
            window_id: 'opening',
            event_id: 'trust',
            question_id: null,
            dialog: 'trust',
            fingerprint: 'fp'
          }
        };
      }
      throw new Error('unexpected operation');
    }
  );
  const session = sessions.createWorkerSession({
    root_dir: ROOT,
    store: w.store,
    hub,
    authorize: w.authorize,
    dialogKinds: async () => ['trust']
  });
  const observe = () =>
    session.observeDialog(
      record,
      () => true,
      async () => target,
      'fp'
    );

  const event = await observe();
  const before = w.inspect();
  await observe();
  const repeated = w.inspect();
  target.owner = [13, 35];
  const replaced = await observe();

  expect(event).toBe('trust');
  expect(before).toMatchObject({
    phase: 'starting',
    manual_trust: 'fp',
    owner: [12, 34],
    window_id: 'opening',
    session_id: null,
    generation: null,
    question_id: null
  });
  expect(repeated).toEqual(before);
  expect(replaced).toBeNull();
  expect(w.inspect().manual_trust).toBeUndefined();
});

/** @param {ReturnType<typeof threadFixture>} w */
async function startingInstruction(w) {
  const target = w.ledger.target;
  const row = {
    ...w.row,
    owner: target.owner,
    terminal: target.terminal,
    session_id: null,
    generation: null,
    launch_owner: [42, 77],
    phase: 'starting',
    manual_trust: 'fp',
    question_id: null
  };
  writeHubRecord(w.dir, 'control.json', row);
  w.active.store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { session_id: null }
  });
  const opening = { ...target, launch_owner: row.launch_owner, input_gen: '3' };
  delete opening.transcript;
  delete opening.file;
  delete opening.opening_generation;
  Object.assign(w.ledger, {
    target: opening,
    session_id: null,
    generation: null
  });
  const lookup = await w.lookup();
  const held = await w.hold();
  w.restart();
  return { lookup, held, target, row };
}

test('W6 moves only a verified startup instruction onto the first session of the same opening', async () => {
  const w = threadFixture();
  const { held, target, row, lookup } = await startingInstruction(w);
  w.active.store.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { session_id: SID }
  });
  writeHubRecord(w.dir, 'control.json', {
    ...row,
    manual_trust: null,
    phase: 'conversation',
    session_id: SID,
    generation: 71
  });

  const early = await w.send();
  Object.assign(w.ledger, { target, session_id: SID, generation: 71 });
  const bound = await w.send();

  expect(lookup).toMatchObject({
    phase: 'starting',
    startup_fingerprint: 'fp',
    session_id: null,
    generation: null
  });
  expect(held.state).toBe('reserved');
  expect(early.state).toBe('refused');
  expect(bound.state).toBe('reserved');
});

test('W6 retires a cancelled opening without sending its instruction', async () => {
  const w = threadFixture();
  const { row } = await startingInstruction(w);
  writeHubRecord(w.dir, 'control.json', { ...row, cancelled: true });

  const next = await w.lookup();
  Object.assign(w.ledger, {
    body: null,
    state: 'refused',
    reason: 'target_changed'
  });
  const finished = await w.finish('superseded');

  expect(next.state).toBe('superseded');
  expect(finished.state).toBe('finished');
  expect(w.active.store.launchBlocked(ROOT, BEAD)).toBe(false);
});

test.each(['owner', 'worktree', 'manual_trust'])(
  'W6 rejects trust after %s changes',
  async (field) => {
    const { w, data, now } = await dialogFixture(true);
    writeHubRecord(w.dir, 'control.json', {
      ...w.row,
      [field]:
        field === 'owner'
          ? [43, 88]
          : field === 'worktree'
            ? '/different'
            : null
    });

    const result = await w.active.service.reply(data);

    expect(now.state).toBe('active');
    expect(result?.accepted).toBe(false);
  }
);

// Keep the provider's PTY driver, recordings, bridge and assertions. Only
// replace its in-memory Worker transport with the candidate's HTTP routes.
const CONTINUITY_DRIVER = String.raw`
import hashlib, json, os, sys, threading, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import pytest

origin, release, repo, provider, worker_state, suite = sys.argv[1:]
dialog = suite == "C2"
sys.path[:0] = [release, repo + "/tests/session_hub", repo + "/tests", repo + "/src/claude/scripts/discord-bridge", repo + "/src"]
import shell.lib
shell.lib.__path__.append(str(Path(repo) / "src/shell/lib"))
from shell.lib import session_client
from shell.lib.session_hub import api_v1, worker_delivery, worker_session
assert Path(worker_session.__file__).resolve().is_relative_to(Path(release).resolve())
assert Path(session_client.__file__).resolve().is_relative_to(Path(repo).resolve())

class Candidate:
    def __init__(self):
        self.passed = set()
        self.expected = set()

    def pytest_collection_modifyitems(self, items):
        items[:] = [item for item in items if item.callspec.params["agent"] == provider]
        if dialog:
            cases = {(item.callspec.params["kind"], item.callspec.params["choice"]) for item in items}
            expected = {("permission", choice) for choice in ("allow_once", "deny", "changed", "handled", "ended", "unknown", "unsupported")}
            expected.update({("protected","approve"),("protected","deny")})
            expected.update((kind, choice) for kind in ("trust","starting") for choice in ("trust","exit"))
        else:
            phases = ("idle", "running", "open", "free", "closed", "terminal", "absent")
            cases = {(item.callspec.params["phase"], item.callspec.params["reply_to_post"]) for item in items}
            expected = {(phase, reply) for phase in phases for reply in (True, False)}
        assert len(items) == len(expected) and cases == expected, (provider, cases)
        self.expected = {item.nodeid for item in items}

    def pytest_runtest_logreport(self, report):
        if report.when == "call" and report.passed:
            self.passed.add(report.nodeid)
        if report.skipped or report.failed:
            print(provider, report.nodeid, report.outcome, file=sys.stderr)

    @pytest.fixture(autouse=True)
    def use_candidate(self, request, monkeypatch):
        import test_worker_continuity as fixture
        params = request.node.callspec.params
        phase = params["kind" if dialog else "phase"]
        choice = params.get("choice")
        original = fixture.question_window
        def connected(j, *args, **kwargs):
            monkeypatch.setenv("XDG_STATE_HOME", worker_state)
            root = Path(j.worker_client.root)
            j.worker_client.cut["workspace_id"] = root.name[:40] + "-" + hashlib.sha256(str(root).encode()).hexdigest()[:12]
            return original(j, *args, **kwargs)
        monkeypatch.setattr(fixture, "question_window", connected)
        active = []
        class Reads(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                w = active[0]
                op, data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if op == "capabilities":
                    result = api_v1.capabilities()
                    if choice == "unsupported":
                        result = dict(result, worker_dialog_decision=dict(version=1,agents={provider:["plan","trust"]}))
                elif op == "inspect":
                    live = w.hub.mux._pane(w.pane.id)
                    result = dict(session_id=fixture.SID, agent=w.runtime, socket=w.hub.socket,
                                  alive="alive" if live else "dead")
                elif op == "get":
                    result = dict(event=w.j.get(data["id"]))
                elif op == "details":
                    result = dict(details=w.j.details(w.j.get(data["id"]),full=True))
                else:
                    assert op in ("delivery-status", "status", "observe")
                    result = fixture.command(w.j, op, **data)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(dict(result, ok=True)).encode())
        reads = ThreadingHTTPServer(("127.0.0.1",0), Reads)
        thread = threading.Thread(target=lambda: reads.serve_forever(poll_interval=.02), daemon=True)
        thread.start()
        cls = fixture.DialogWorker if dialog else fixture.TextWorker
        prior = cls.request
        def route(worker, endpoint, **params):
            if not endpoint.startswith(("notice-owner/cutover","session-window/","session-reply")):
                return prior(worker, endpoint, **params)
            if not active:
                w = worker.w
                active.append(w)
                if not dialog:
                    w.record.update(turn=w.live["turn"], choices=w.live["choices"],
                                    question_state="open" if w.record["question_id"] else None)
                elif phase == "starting":
                    w.record.update(turn=None, launch_owner=w.record["owner"])
                elif phase == "protected":
                    w.record.update(turn=w.notice["turn"], question_state="open")
                elif phase == "permission":
                    w.record.update(permission=dict(event_id=w.notice["id"],key=w.notice["key"],
                                                    fingerprint=w.notice.get("worker_fingerprint")))
                w.save()
                setup = dict(control=w.record,phase=phase,choice=choice,case=request.node.nodeid,port=reads.server_port,cut=w.j.worker_client.cut,
                             state=os.environ["XDG_STATE_HOME"])
                with urllib.request.urlopen(origin + "/fixture",json.dumps(setup).encode(),timeout=5) as response:
                    assert response.status == 200
            client = object.__new__(worker_delivery.WorkerClient)
            client.origin,client.root = origin, str(active[0].root)
            if dialog and phase == "starting" and worker.w.record.get("session_id") and not getattr(worker,"bound",False):
                with urllib.request.urlopen(origin + "/bound",json.dumps(worker.w.record).encode(),timeout=5) as response:
                    assert response.status == 200
                worker.bound = True
            result = client.request(endpoint, **params)
            if dialog and endpoint == "session-reply" and params.get("decision") and result.get("accepted"):
                worker.decisions.append(params)
            if dialog and phase == "protected" and endpoint == "session-window/finish" and params.get("decision") and params["result"]["status"] == "done":
                worker.w.record.update(question_id=None,event_id=None,question_state=None,fingerprint=None,choices=[])
                worker.w.save()
            if endpoint == "session-window/reserve" and params["operation"] == "send" and result["state"] == "reserved":
                worker.sends.append(params["text"]["message_id"])
            return result
        monkeypatch.setattr(cls,"request",route)
        try:
            yield
            assert active
        finally:
            reads.shutdown()
            reads.server_close()
            thread.join()

plugin = Candidate()
case = "test_c2_worker_decision_and_waiting_instruction" if dialog else "test_c1_worker_thread_submission"
rc = pytest.main(["-v","--tb=short","-p","no:cacheprovider",repo + "/tests/session_hub/test_telegram_control_herdr_live.py::"+case],plugins=[plugin])
assert rc == 0 and len(plugin.passed) == (13 if dialog else 14) and plugin.passed == plugin.expected, (provider, rc, plugin.expected - plugin.passed)
print(suite,"verified",provider,len(plugin.passed))
`;

// Keep the pane, process checks, opening ledger, conditional close and status
// on the installed hub. The child speaks one JSON line at a time to this Worker.
const RESTORED_DRIVER = String.raw`
import contextlib, hashlib, json, os, re, subprocess, sys, time
from datetime import datetime, timezone
from pathlib import Path
import pytest
release, repo, state, node = sys.argv[1:]
sys.path[:0] = [release, repo + "/tests/session_hub", repo + "/tests", repo + "/src/claude/scripts/discord-bridge", repo + "/src"]
import shell.lib
shell.lib.__path__.append(repo + "/src/shell/lib")
from shell.lib.session_hub import mux as mapping, api_v1, claude, delivery, env, herdr, procs, window_handoff, worker_restored, worker_session, worker_text
from session_hub.test_worker_restored_herdr import RUNNER, server, until, save
from session_hub.test_worker_restored import FIXTURES, IDLE, codex_call
assert Path(worker_restored.__file__).resolve().is_relative_to(Path(release).resolve())
caps = api_v1.capabilities()
assert caps["worker_restored"]["completed_evidence"] == 1
root = Path.cwd().resolve()
original = {os.path.realpath(p) for p in (herdr.default_socket(), os.getenv("HERDR_SOCKET_PATH")) if p}
launch = time.time_ns() // 1000
subprocess.run(["cc","-x","c","-","-o","codex"],input=RUNNER,text=True,check=True)
# The recording is wider and taller than this pane. Keep its input box in view.
rows = [re.sub("─{40,}","─"*40,row) for row in (FIXTURES / IDLE["claude"]).read_text().split("\n") if "focus-events" not in row]
while not re.sub(r"\x1b\[[0-9;?]*[A-Za-z]","",rows[-1]).strip():
    rows.pop()
screen = "\r\n".join(rows)
program = RUNNER.replace(r'printf("\033[1m›\033[0m \033[2mReady\033[0m\r\n");',
                         'fputs(' + json.dumps(screen, ensure_ascii=False).replace(r"\u001b",r"\033") + ',stdout);')
assert program != RUNNER
subprocess.run(["cc","-x","c","-","-o","claude"],input=program,text=True,check=True)
time.sleep(max(0,(launch + 3000000 - time.time_ns() // 1000)/1e6))
boot = time.time_ns() // 1000
stamp = datetime.fromtimestamp((boot-100000)/1e6,timezone.utc).isoformat()
def send(value):
    print(json.dumps(value),flush=True)

with pytest.MonkeyPatch.context() as patch, contextlib.contextmanager(server.__wrapped__)(patch) as mux:
    home = Path(mux.socket).parent
    assert home == Path.home() and home.name.startswith("hwc-") and mux.socket == str(home / "api.sock")
    assert Path(mux.socket).is_socket() and os.path.realpath(mux.socket) not in original
    listener = procs.proc_info(mux.server_pid())
    assert listener and listener.comm == "herdr" and listener.ppid == os.getpid() and listener.start > boot
    patch.setenv("XDG_STATE_HOME",state)
    patch.setenv("CLAUDE_BRIDGE_DIR",str(home / "bridge"))
    patch.setattr(procs,"boot_time_us",lambda: boot)
    journal = delivery.Journal(home / "journal")
    config = env.Config(allowed_roots=[str(root)],herdr=env.HerdrConfig(socket=mux.socket),claude_bin=str(root/"claude"))
    neighbor = mux.open_window("restored",str(root),["/bin/sh"],"neighbor")
    cases, agents, closed = {}, {}, []
    patch.setattr(claude.ClaudeRuntime,"list_live",lambda *args:
                  [dict(sessionId=sid,pid=pid,status="idle",cwd=str(root)) for sid,pid in agents.items() if procs.proc_info(pid)])
    transport = herdr.call
    active, injected = None, False
    def observe(socket,method,params=None,**kwargs):
        global injected
        assert socket == mux.socket
        if active and active["case"] == "input" and method == "pane.list" and not injected:
            with journal._transaction() as db:
                injected = bool(worker_restored.pending(db,str(root),active["id"]))
            if injected:
                transport(socket,"pane.send_keys",dict(pane_id=active["pane"],keys=["x"]))
                until(lambda: transport(socket,"fork.window.read",dict(pane_id=active["pane"],action="inspect"))["input_gen"]>0)
        if method == "fork.window.close_pane":
            assert active and params["ticket"] and params["pane_id"] == active["pane"]
            closed.append(active["id"])
        return transport(socket,method,params,**kwargs)
    patch.setattr(herdr,"call",observe)
    def shared_check(key,folder):
        def digest(value):
            return hashlib.sha256(json.dumps(value,separators=(",",":")).encode()).hexdigest()
        host = root/"bin/verification-resources"
        host.parent.mkdir(exist_ok=True)
        directory = root/".local/state/bdui/verification-v1"
        request = dict(version=1,workspace="beads-ui",route="check",kind="test",scope="full",stage="pre-handoff",
                       owner=key,attempt_id=key,bead_id=key,owner_pid=999991,worktree=str(root),candidate="a"*40,
                       handoff=True,request_id="check-"+key)
        name = str(directory/digest(request["request_id"]))
        output = name+"-fb661680-4582-41c5-bfb2-09524a591006"
        record = dict(request=request,pid=999993,output=output,worker_control=str(folder/"control.json"),host=str(host))
        binding = digest(record)
        save(Path(name+".json"),record)
        save(Path(name+".request"),request)
        save(directory/("attempt-"+digest(key)),dict(file=name+".json",journal=name+".json",attempt_id=key,
             repo=str(root),bead_id=key,worktree=str(root),candidate="a"*40,ticket=3,generation=1,binding=binding,
             remaining="implementation",wrapper=dict(pid=999993,pgid=999991,started_at=launch//1000+10)))
        save(Path(output+".accepted"),dict(ticket=3,generation=1,attempts=0,accepted_ms=launch//1000+100))
        save(Path(output+".capture"),dict(ok=True))
        save(Path(output+".exit"),dict(binding=binding,exit=0,hash=hashlib.sha256(Path(output+".capture").read_bytes()).hexdigest()))
        save(Path(name+".json.decision"),dict(accepted=True,binding=binding,ticket=3,owner=dict(pid=999991,pgid=999991,started_at=launch//1000)))
        save(Path(name+".json.done"),dict(ticket=3,exit=0,at_ms=launch//1000+500))
        save(Path(name+".json.resume"),dict(ticket=3,binding=binding,at_ms=launch//1000+550,phase="implementation"))
        status = dict(version=1,ticket=3,generation=1,attempts=1,attempt_limit=1,kind="test",scope="full",
                      candidate="a"*40,state="finished",child_live=False,exit=0,accepted_ms=launch//1000+100,
                      started_ms=launch//1000+200,finished_ms=launch//1000+300,confirmed_ms=launch//1000+400)
        host.write_text("#!"+node+"\nif(process.argv[3]!=='status')process.exit(1);console.log(JSON.stringify("+json.dumps(status)+"))")
        host.chmod(0o700)
    def open_case(n,agent,case):
        sid = f"00000000-0000-4000-8000-{n:012d}"
        key = f"test-{n}"
        folder = worker_session.record_path(str(root),key).parent
        log = root/sid
        if agent == "codex":
            prefix = [dict(type="session_meta",payload=dict(id=sid,cwd=str(root))),
                      dict(type="event_msg",payload=dict(type="task_started",turn_id=key))]
            tail = []
            if case == "ended":
                for i in range([1,10,4,3,3][n-1]):
                    tail.extend(codex_call("start"+str(i),'await eval(load("run"))()',dict(session_id=101+i)))
                    tail.extend(codex_call("poll"+str(i),f"text(await tools.write_stdin({{session_id:{101+i}}}))",
                                           dict(session_id=101+i,chunk_id=str(i),output="",wall_time_seconds=1,original_token_count=0)))
            if case != "interrupted":
                tail.append(dict(type="event_msg",payload=dict(type="task_complete",turn_id=key)))
        else:
            prefix = [dict(type="user",uuid=key,cwd=str(root),sessionId=sid,message=dict(content="work")),
                      dict(type="assistant",uuid="answer",sessionId=sid,message=dict(content="ok"))]
            tail = [] if case=="interrupted" else [
                dict(type="system",subtype="turn_duration",uuid="end",sessionId=sid),
                dict(type="system",subtype="compact_boundary",uuid="boundary",logicalParentUuid="end",compactMetadata=dict(trigger="auto")),
                dict(type="user",uuid="summary",parentUuid="boundary",isCompactSummary=True,isVisibleInTranscriptOnly=True,message=dict(content="sum")),
                dict(type="attachment",attachment=dict(type="model"))]
        lines = lambda rows: "".join(json.dumps(dict(row,timestamp=stamp))+"\n" for row in rows)
        log.write_text(lines(prefix+tail)+('{"type":"cost-state"}\n' if agent=="claude" else ""))
        owner = dict(attempt_id=key,bead_id=key,mux="herdr",pane_id=f"w99:p{n}",bootstrap_pid=999991,
                     bootstrap_started_at=launch//1000,pane_group=999991)
        route = dict(origin="adoptable",agent=agent,root_dir=str(root),cwd=str(root),attempt_id=key,
                     front_end=dict(option=delivery.WORKER_LANE,value=key),continuity=True,terminal="old-"+key,
                     pane_id=owner["pane_id"],launch_owner=[999991,launch],worker_owner=[999992,launch+1])
        window = journal.opened(mux.socket,route["terminal"],key,route,sid,launch+1, since=launch/1e6)
        journal.bind(window,sid,launch+1,log)
        basic = case=="basic"
        save(folder/"control.json",dict(version=1,root_dir=str(root),attempt_id=key,agent=agent,bead_id=key,
             session_id=sid,window_id=window,owner=route["worker_owner"],generation=launch+1,socket=mux.socket,
             pane=route["pane_id"],terminal=route["terminal"],worktree=str(root),turn=key,
             cursor=log.stat().st_size if basic else len(lines(prefix).encode()),active=True,phase="work",
             state="idle" if basic else "running",position="implementation",commands_stopped=basic,edits_stopped=basic,
             children_stopped=basic,shared_operation=n==6,interruptible=not basic and n!=6))
        save(folder/"owner.json",owner)
        save(folder/"conversation.json",dict(attempt_id=key,session_id=sid) if agent=="claude" else dict(owner,session_id=sid))
        if n==6:
            shared_check(key,folder)
        pane = mux.open_window("restored",str(root),[str(root/agent),"resume" if agent=="codex" else "--resume",sid,case],key)
        until(lambda: ("Ready" if agent=="codex" else "Claude") in (mux.screen_text(pane.id) or ""))
        mux.call("pane.report_agent",dict(pane_id=pane.id,source="herdr:"+agent,agent=agent,state="idle",agent_session_id=sid))
        for marker,value in (("@hub_opened","1"),("@bdui_continuity","1"),("@bdui_worker_attempt",key)):
            assert mux.set_pane_option(pane.id,marker,value)
        if agent=="claude":
            agents[sid] = pane.pid
        save(folder/"gone.json",dict(owner,code=None,restored=True,at=time.time_ns()//1000000))
        if case=="question":
            journal.publish(window,"question","pending",question_state="closed_unanswered")
        if case=="draft":
            (root/"draft").touch()
            until(lambda:"unsent" in (mux.screen_text(pane.id) or ""))
        if case=="text":
            with journal._transaction() as db:
                worker_text.schema(db)
                db.execute("INSERT INTO worker_texts(message_id,session_id,state) VALUES ('51',?,'queued')",(sid,))
        if case=="reservation":
            with journal._transaction() as db:
                window_handoff._schema(db)
                db.execute("INSERT INTO window_requests(root,attempt,id,stage,request) VALUES (?,?,?,?,?)",
                           (str(root),key,"human","reserved","{}"))
        cases[key]=dict(id=key,agent=agent,sid=sid,case=case,pane=pane.id,pid=pane.pid)
    for n,case in enumerate(["ended"]*9+["interrupted"]*2+["input","draft","question","text","reservation","owner","reopened"],1):
        open_case(n,"claude" if n in (6,7,8,9,11) else "codex",case)
    send(dict(boot=boot//1000,launch=launch//1000,root=str(root),caps=caps))
    for line in sys.stdin:
        op,body = json.loads(line)
        assert mux.server_pid()==listener.pid and mux._pane(neighbor.id)["terminal_id"]==neighbor.terminal
        if op=="prepare":
            open_case(19+body,"codex","basic")
            send(list(cases.values()))
        elif op=="list":
            send([dict(pane=p["pane_id"],dead="0",mux="herdr",attempt_id=mapping.row_tokens(p).get("bdui_worker_attempt"),
                       session_id=mapping.row_session_id(p)) for p in mux.call("pane.list")["panes"]])
        elif op=="check":
            assert all(mux._pane(c["pane"]) and procs.proc_info(c["pid"]) for key,c in cases.items() if key not in closed)
            assert injected == body
            send(closed)
        elif op=="stop":
            break
        else:
            active=cases[body["attempt_id"]]
            result=worker_restored.command(journal,op,body,config)
            if op=="close" and active["id"] in closed:
                until(lambda: mux._pane(active["pane"]) is None and procs.proc_info(active["pid"]) is None)
            send(result)
            active=None
`;

test.skipIf(process.env.SESSION_HUB_LIVE_HERDR !== '1')(
  'C1 discovers completed panes on an isolated Herdr and reconciles each close once after restart',
  async () => {
    const { spawn } = await import('node:child_process');
    const { createInterface } = await import('node:readline');
    const home = process.env.SESSION_HUB_TEST_HOME || os.homedir();
    const release = fs.realpathSync(
      path.join(home, '.local/share/session-hub/current')
    );
    const dotfiles = path.join(home, 'GitHub/dotfiles');
    const sandbox = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'restored-c1-'))
    );
    const state = path.join(sandbox, 'state');
    vi.stubEnv('XDG_STATE_HOME', state);
    vi.stubEnv('HOME', sandbox);
    fs.mkdirSync(path.join(sandbox, '.local/bin'), { recursive: true });
    fs.symlinkSync(
      path.join(home, '.local/bin/herdr'),
      path.join(sandbox, '.local/bin/herdr')
    );
    const child = spawn(
      path.join(dotfiles, '.venv/bin/python'),
      [
        '-B',
        '-u',
        '-c',
        RESTORED_DRIVER,
        release,
        path.join(dotfiles, '.worktrees/.repo-ops-deploy'),
        state,
        process.execPath
      ],
      {
        cwd: sandbox,
        env: {
          HOME: sandbox,
          TMPDIR: sandbox,
          PATH: process.env.PATH,
          XDG_STATE_HOME: state,
          XDG_CACHE_HOME: path.join(sandbox, 'cache'),
          XDG_CONFIG_HOME: path.join(sandbox, 'config'),
          XDG_DATA_HOME: path.join(sandbox, 'data'),
          SESSION_HUB_LIVE_HERDR: '1',
          PYTHONDONTWRITEBYTECODE: '1'
        }
      }
    );
    let errors = '';
    child.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    const exit = new Promise((resolve) => {
      child.once('error', (error) => {
        errors += error.message;
        resolve(-1);
      });
      child.once('close', resolve);
    });
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    /** @param {string} [op]
     * @param {any} [body] */
    async function exchange(op, body) {
      if (op) {
        child.stdin.write(JSON.stringify([op, body]) + '\n');
      }
      const line = await lines.next();
      if (line.done) {
        throw new Error(errors || 'missing isolated hub response');
      }
      return JSON.parse(line.value);
    }
    const launch = vi.fn();
    const sha = 'a'.repeat(40);
    try {
      const { root, boot, launch: started, caps } = await exchange();
      expect(root).toBe(sandbox);
      const uptime = vi
        .spyOn(os, 'uptime')
        .mockImplementation(() => (Date.now() - boot) / 1000);
      onTestFinished(() => uptime.mockRestore());
      const expected = /** @type {string[]} */ ([]);
      const modes = [
        [false, false],
        [true, false],
        [false, true],
        [true, true]
      ];
      for (const [i, [worker, hub]] of modes.entries()) {
        const cases = await exchange('prepare', i);
        expect(cases).toHaveLength(19 + i);
        const store = createQueueStore();
        for (const item of cases) {
          const attempt = {
            bead_id: item.id,
            attempt_id: item.id,
            runner: item.agent,
            session_id: item.sid,
            repo: root,
            status: 'done',
            transport: 'hub',
            hub_phase: 'closed',
            started_at: started,
            finished_at: boot - 1,
            target_base: 'main',
            interactive: {
              pane_id: readHubRecord(
                hubAttemptDirectory(root, item.id),
                'owner.json',
                item.id
              ).pane_id,
              mux: 'herdr'
            },
            ...(item.case === 'interrupted'
              ? {
                  quickfix_lane: true,
                  quickfix_landing: {
                    cursor: 'parent_close',
                    head_sha: sha,
                    reason: null
                  }
                }
              : {})
          };
          const archive = attemptRecordPath(root, item.id, item.id);
          fs.mkdirSync(path.dirname(archive), { recursive: true });
          fs.writeFileSync(archive, JSON.stringify(attempt));
        }
        // A legacy peer has only the base protocol. Restrict the corresponding
        // boundary and reject any extended call that escapes it.
        const supported = structuredClone(caps);
        if (!hub) {
          delete supported.worker_restored.completed_evidence;
        }
        const statuses = /** @type {string[]} */ ([]);
        const calls = /** @type {string[]} */ ([]);
        const driver = async (
          /** @type {string} */ operation,
          /** @type {any} */ body
        ) => {
          if (operation === 'capabilities') {
            const result = structuredClone(supported);
            if (!worker) {
              delete result.worker_restored.completed_evidence;
            }
            return { ...result, ok: true };
          }
          if (!operation.startsWith('worker-restored ')) {
            throw new Error(operation);
          }
          if (body.completed_evidence && !(worker && hub)) {
            throw new Error('unsupported evidence');
          }
          const op = operation.split(' ')[1];
          const result = await exchange(op, body);
          if (op === 'close') {
            calls.push(body.attempt_id);
          }
          if (
            op === 'status' &&
            result.outcome === 'completed' &&
            result.state === 'absent'
          ) {
            statuses.push(body.attempt_id);
          }
          return { ...result, ok: true, mux: 'herdr' };
        };
        const restart = () =>
          createScheduler(
            /** @type {any} */ ({
              store,
              workerDelivery: { hub: driver, connect: () => {} },
              interactiveLauncher: {
                launch,
                listPanesExtended: async (
                  /** @type {string} */ _marker,
                  extended = false
                ) => ({
                  ok: true,
                  rows: extended ? await exchange('list') : []
                })
              },
              bd: {
                snapshotBead: async () => ({
                  repo: root,
                  target_base: 'main',
                  status: 'closed'
                }),
                readIssue: async (/** @type {string} */ id) => ({
                  id,
                  status: id === 'test-18' ? 'open' : 'closed',
                  ...(id === 'test-17' ? { assignee: 'another-owner' } : {}),
                  closed_at: new Date(boot - 2).toISOString(),
                  ...(['test-10', 'test-11'].includes(id)
                    ? {
                        close_reason: 'landed: ' + sha,
                        metadata: { impl_review: 'codex@' + sha }
                      }
                    : {})
                })
              },
              gitRun: async (/** @type {string[]} */ args) => ({
                code: args[0] === 'show' ? 1 : 0,
                stdout:
                  args[0] === 'ls-remote' ? sha + '\trefs/heads/main' : '',
                stderr: ''
              }),
              worktree: { pathFor: () => root }
            })
          );
        const targets = ['test-' + (19 + i)];
        if (worker && hub) {
          targets.push(
            ...Array.from({ length: 11 }, (_, k) => 'test-' + (k + 1))
          );
        }
        expected.push(...targets);

        await restart().reconcileInteractiveSessions(root);
        await restart().reconcileInteractiveSessions(root);
        const effects = await exchange('check', worker && hub);

        expect(effects.sort()).toEqual([...expected].sort());
        expect(statuses.sort()).toEqual([...targets].sort());
        expect(calls.filter((id) => id !== 'test-12').sort()).toEqual(
          [...targets].sort()
        );
        expect(launch).not.toHaveBeenCalled();
      }
      child.stdin.end(JSON.stringify(['stop', null]) + '\n');
      expect(await exit, errors).toBe(0);
    } finally {
      if (!child.stdin.writableEnded) {
        child.stdin.end();
      }
      await exit;
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  },
  540000
);

test.skipIf(process.env.SESSION_HUB_LIVE_HERDR !== '1').each(['C1', 'C2'])(
  '%s submits through the installed hub and a disposable Herdr for all provider cases',
  async (suite) => {
    const count = suite === 'C1' ? 14 : 13;
    const { default: express } = await import('express');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { registerNoticeOwnerRoutes } =
      await import('../routes/worker-notice-owner.js');
    const home = process.env.SESSION_HUB_TEST_HOME || os.homedir();
    const release = fs.realpathSync(
      path.join(home, '.local/share/session-hub/current')
    );
    const dotfiles = path.join(home, 'GitHub', 'dotfiles');
    const provider = path.join(dotfiles, '.worktrees', '.repo-ops-deploy');
    // Every pytest workspace has its own slug. Keep Node's state root
    // constant while the three sets of requests interleave.
    const worker_state = process.env.XDG_STATE_HOME || '';
    if (!worker_state) {
      throw new Error('Missing isolated Worker state');
    }
    vi.stubEnv('DISCORD_USER_ID', '12');

    /** @param {string} runtime */
    async function runProvider(runtime) {
      const sandbox = fs.mkdtempSync(
        path.join(os.tmpdir(), 'thread-' + suite + '-')
      );
      const app = express();
      /** @type {Map<string,{phase:string,choice:string,name:string,store:ReturnType<typeof createQueueStore>,service:ReturnType<typeof deliveries.createWorkerDelivery>}>} */
      const cases = new Map();
      app.use(express.json({ type: '*/*' }));
      app.post('/fixture', (req, res) => {
        const { cut, control, phase, state, port, case: name } = req.body;
        const root = cut.root_dir;
        if (
          !fs
            .realpathSync(root)
            .startsWith(fs.realpathSync(sandbox) + path.sep) ||
          state !== worker_state ||
          cases.has(root) ||
          control.agent !== runtime ||
          control.root_dir !== root ||
          !Number.isInteger(port) ||
          workspaceSlug(root) !== cut.workspace_id
        ) {
          res.sendStatus(400);
          return;
        }
        const store = createQueueStore();
        const feed = createHistoryFeed({ workspace_root: root });
        const owner = createNoticeOwner({
          workspace_root: root,
          feed,
          notifier: /** @type {any} */ ({})
        });
        owner.setBoundary({ ...cut, state: 'active' });
        const { attempt_id, bead_id, session_id, agent } = control;
        const appended = store.appendAttempt(root, {
          expected_revision: store.snapshot(root).revision,
          attempt: /** @type {any} */ ({
            attempt_id,
            bead_id,
            session_id,
            runner: agent,
            transport: 'hub',
            hub_phase: control.active ? 'live' : 'closed',
            status: control.active ? 'running' : 'retry_wait',
            continuity: { phase: control.phase, slot: false },
            interactive: { pane_id: control.pane, mux: 'herdr' }
          })
        });
        if (!appended.ok) {
          res.sendStatus(409);
          return;
        }
        const service = deliveries.createWorkerDelivery({
          root_dir: root,
          store,
          feed,
          owner,
          hub: async (op, data) => {
            const reply = await fetch('http://127.0.0.1:' + port, {
              method: 'POST',
              body: JSON.stringify([op, data]),
              signal: AbortSignal.timeout(7000)
            });
            return reply.json();
          }
        });
        __registerWorkerAttachmentForTest(
          root,
          /** @type {any} */ ({ workerDelivery: service, noticeOwner: owner })
        );
        cases.set(root, {
          phase,
          name,
          choice: req.body.choice,
          store,
          service
        });
        res.sendStatus(200);
      });
      app.post('/bound', (req, res) => {
        const { root_dir, attempt_id, session_id } = req.body;
        const entry = cases.get(root_dir);
        if (
          entry?.phase !== 'starting' ||
          !session_id ||
          !entry.store.updateAttempt(root_dir, {
            attempt_id,
            patch: { session_id }
          }).ok
        ) {
          res.sendStatus(409);
          return;
        }
        res.sendStatus(200);
      });
      registerNoticeOwnerRoutes(app, {
        workspaceKey: (key) =>
          typeof key === 'string' && cases.has(key) ? key : null
      });
      const server = app.listen(0, '127.0.0.1');
      try {
        await new Promise((resolve, reject) => {
          server.once('listening', () => resolve(true));
          server.once('error', reject);
        });
        const address = server.address();
        if (!address || typeof address === 'string') {
          throw new Error('Worker address unavailable');
        }
        fs.mkdirSync(path.join(sandbox, '.local/bin'), { recursive: true });
        fs.symlinkSync(
          path.join(home, '.local/bin/herdr'),
          path.join(sandbox, '.local/bin/herdr')
        );

        const result = await promisify(execFile)(
          path.join(dotfiles, '.venv/bin/python'),
          [
            '-B',
            '-c',
            CONTINUITY_DRIVER,
            'http://127.0.0.1:' + address.port,
            release,
            provider,
            runtime,
            worker_state,
            suite
          ],
          {
            cwd: sandbox,
            env: {
              PATH: process.env.PATH,
              HOME: sandbox,
              TMPDIR: sandbox,
              XDG_STATE_HOME: path.join(sandbox, 'state'),
              XDG_CONFIG_HOME: path.join(sandbox, 'config'),
              XDG_CACHE_HOME: path.join(sandbox, 'cache'),
              XDG_DATA_HOME: path.join(sandbox, 'data'),
              SESSION_HUB_LIVE_HERDR: '1',
              PYTHONDONTWRITEBYTECODE: '1'
            },
            timeout: 540000,
            maxBuffer: 1024 * 1024
          }
        ).catch((error) => {
          throw new Error([error.code, error.stdout, error.stderr].join('\n'));
        });

        expect(result.stdout).toContain(
          suite + ' verified ' + runtime + ' ' + count
        );
        expect(cases.size).toBe(count);
        for (const [root, entry] of cases) {
          const attempts = Object.values(entry.store.snapshot(root).attempts);
          expect(attempts, entry.name).toMatchObject([
            {
              attempt_id: 'UI-7-1',
              status: entry.phase === 'terminal' ? 'retry_wait' : 'running'
            }
          ]);
          if (suite === 'C2') {
            const delivered = ![
              'ended',
              'changed',
              'handled',
              'unknown',
              'exit'
            ].includes(entry.choice);
            expect(
              entry.service.windows.pendingTexts(),
              entry.name
            ).toHaveLength(delivered ? 1 : 0);
            continue;
          }
          expect(entry.service.windows.pendingTexts(), entry.name).toHaveLength(
            entry.phase === 'absent' ? 0 : 1
          );
          expect(entry.service.windows.blocked(attempts[0]), entry.name).toBe(
            false
          );
          expect(entry.store.launchBlocked(root, 'UI-7'), entry.name).toBe(
            entry.phase !== 'absent'
          );
        }
        return cases.size;
      } catch (error) {
        throw new Error(runtime + ' ' + suite + ' ' + String(error));
      } finally {
        server.closeAllConnections();
        server.close();
        fs.rmSync(sandbox, { recursive: true, force: true });
      }
    }
    try {
      const results = await Promise.allSettled(
        ['claude', 'codex', 'agy'].map(runProvider)
      );
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [String(result.reason)] : []
      );
      if (failures.length) {
        throw new Error(failures.join('\n'));
      }
      expect(
        results.reduce(
          (n, r) => n + (r.status === 'fulfilled' ? r.value : 0),
          0
        )
      ).toBe(3 * count);
    } finally {
      __resetWorkerAttachmentsForTest();
    }
  },
  600000
);

test('matches Python control fingerprints across nested keys and UTF-16 escapes', () => {
  const row = { 한글: '\x7f\x03\t😀', 12: { z: 1, a: '\n' }, 2: [false, null] };

  const digest = windowDigest(row);

  expect(digest).toBe(
    '33b2f53fe6cf922b3cfb9461d66367714e3f4f46bf751838a0ac6d033d9e74fd'
  );
});

/** @param {any} row
 * @param {string} [operation]
 */
function windowTarget(row, operation = 'close-pane') {
  return {
    version: 1,
    root_dir: ROOT,
    attempt_id: ID,
    bead_id: BEAD,
    session_id: SID,
    workspace_id: workspaceSlug(ROOT),
    target: {
      socket: 'socket',
      run_id: 'run',
      pane: 'pane',
      workspace: 'w',
      tab: 't',
      terminal: 'restored',
      pgid: 92,
      start: '1234',
      generation: '9',
      input_gen: '3'
    },
    owner: [92, 1234],
    operation,
    control: windowDigest(row),
    binding: 'a'.repeat(64)
  };
}

/** @param {any} windows
 * @param {any} row
 * @param {string} [operation]
 * @param {any} [patch]
 */
async function proposed(windows, row, operation = 'close-pane', patch = {}) {
  const target = windowTarget(row, operation);
  const inspection = await windows.handle('inspect', target);
  expect(inspection.state).toBe('active');
  return {
    ...target,
    request_id: 'b'.repeat(64),
    binding: 'c'.repeat(64),
    revision: inspection.revision,
    source: 'user',
    receipt: 'callback-7',
    fingerprint: 'd'.repeat(64),
    inactive: false,
    expires: Date.now() / 1000 + 120,
    ...patch
  };
}

/** @param {any} data */
function originalRequest(data) {
  const request = structuredClone(data);
  delete request.root_dir;
  return request;
}

function barrier() {
  let open = () => {};
  const wait = new Promise((resolve) => {
    open = () => resolve(true);
  });
  return { open, wait };
}

async function windowFixture() {
  const base = fixture('claude');
  await base.restore().observe(ID);
  const state = /** @type {any} */ ({
    stage: 'reserving',
    reservation: null,
    effect: null,
    result: null,
    held_control: null
  });
  const sent = /** @type {any[]} */ ([]);
  const wake = vi.fn();
  const hub = vi.fn(
    /** @type {sessions.WorkerHub} */
    (
      async (op, body) => {
        if (op === 'status' && body.window_request) {
          const read = structuredClone(state);
          if (body.window_ack) {
            const reply = await service.windows.handle('status', {
              ...state.request,
              root_dir: ROOT
            });
            sent.push([body.binding, body.window_ack, reply.state]);
            if (state.lose_ack) {
              throw new Error('lost acknowledgement');
            }
            state.stage = 'finished';
          } else if (state.down) {
            throw new Error('unavailable');
          } else if (state.resends && state.stage === 'finishing') {
            // The hub holds its executor lock, so a nested read changes nothing.
            state.resends = false;
            const reply = await service.windows.handle('finish', {
              ...state.request,
              root_dir: ROOT,
              result: state.result,
              reservation: state.reservation
            });
            sent.push(['finish', null, reply.state]);
            state.stage = reply.state;
            read.stage = reply.state;
          } else if (state.stage === 'checking' && state.live) {
            const reply = await service.windows.handle('status', {
              ...state.request,
              root_dir: ROOT
            });
            if (
              reply.quiescent &&
              (state.effect.processed ||
                state.input_gen > state.effect.input_gen)
            ) {
              read.stage = 'finishing';
              read.result = { status: 'uncertain' };
              Object.assign(state, read);
            }
          }
          return {
            ok: true,
            version: 1,
            window_request: state.old
              ? undefined
              : { ...read, stage: body.window_ack ? 'finished' : read.stage }
          };
        }
        if (op === 'observe' && observation) {
          observation.started.open();
          await observation.end.wait;
        }
        if (state.orphan && op === 'enter' && state.stage !== 'finished') {
          return {
            ok: true,
            operation: op,
            request_id: body.request_id,
            outcome: 'refused',
            reason: 'reconcile_request',
            pending_request: state.request.request_id
          };
        }
        return base.hub(op, body);
      }
    )
  );
  /** @type {{started:ReturnType<typeof barrier>,end:ReturnType<typeof barrier>}|null} */
  let observation = null;
  function boot() {
    const store = createQueueStore();
    store.load(ROOT);
    const feed = createHistoryFeed({ workspace_root: ROOT });
    const owner = createNoticeOwner({
      workspace_root: ROOT,
      feed,
      notifier: /** @type {any} */ ({})
    });
    const service = deliveries.createWorkerDelivery({
      root_dir: ROOT,
      store,
      feed,
      owner,
      hub
    });
    const worker = sessions.createWorkerSession({
      root_dir: ROOT,
      store,
      hub,
      windows: service.windows,
      quiescent: () => true,
      authorize: base.authorize
    });
    service.windows.connectScheduler(() => false, wake);
    return { service, worker, store };
  }
  let { service, worker, store } = boot();
  return {
    ...base,
    state,
    sent,
    wake,
    adapter: hub,
    get windows() {
      return service.windows;
    },
    get queue() {
      return store;
    },
    get worker() {
      return worker;
    },
    restart() {
      ({ service, worker, store } = boot());
    },
    delayObservation() {
      observation = { started: barrier(), end: barrier() };
      return observation;
    },
    /** @param {any} [patch] */
    async approve(patch = {}) {
      const data = await proposed(
        service.windows,
        base.inspect(),
        patch.operation,
        patch
      );
      state.request = originalRequest(data);
      state.stage = 'reserving';
      return data;
    },
    /** @param {any} data */
    async reserve(data) {
      const answer = await service.windows.handle('reserve', data);
      if (answer.state === 'reserved') {
        state.stage = 'reserved';
        state.reservation = answer.reservation;
      }
      return answer;
    }
  };
}

test.each(['user', 'notice', 'scheduled'])(
  'hands off one approved close from %s after reconciling the outstanding input once',
  async (source) => {
    const w = await windowFixture();
    writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', {
      ...w.inspect(),
      request: { operation: 'enter', request_id: 'old' }
    });
    const before = w.inspect();
    const data = await w.approve({ source });
    expect(w.inspect()).toEqual(before);
    expect(w.adapter).not.toHaveBeenCalled();

    const first = await w.reserve(data);
    const duplicate = await w.reserve(data);
    const held = await w.windows.handle('status', data);
    const other = await w.windows.handle('reserve', {
      ...data,
      request_id: 'e'.repeat(64)
    });

    expect(first).toMatchObject({
      state: 'reserved',
      reservation: expect.any(String),
      held_control: windowDigest(w.inspect())
    });
    expect(duplicate).toEqual(first);
    expect(held).toMatchObject({ ...first, quiescent: true });
    expect(other.state).toBe('busy');
    expect(other.reservation).toBeUndefined();
    expect(
      w.adapter.mock.calls.filter(([, body]) => body.request_id)
    ).toHaveLength(1);
    expect(w.operations).toEqual([]);
    expect(w.inspect().request).toBeNull();
  }
);

test.each([
  'old hub',
  'changed owner',
  'expired',
  'later attempt',
  'changed turn',
  'changed pane'
])('refuses a handoff with %s before touching the attempt', async (problem) => {
  const w = await windowFixture();
  const data = await w.approve();
  if (problem === 'old hub') {
    w.state.old = true;
  }
  if (problem === 'changed owner') {
    data.owner[0]++;
  }
  if (problem === 'expired') {
    data.expires = 1;
  }
  if (problem === 'later attempt') {
    w.queue.appendAttempt(ROOT, {
      expected_revision: w.queue.snapshot(ROOT).revision,
      attempt: /** @type {any} */ ({
        ...w.queue.snapshot(ROOT).attempts[ID],
        attempt_id: 'next',
        started_at: Date.now() + 1
      })
    });
  }
  if (problem === 'changed turn' || problem === 'changed pane') {
    writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', {
      ...w.inspect(),
      [problem === 'changed turn' ? 'turn' : 'pane']: 'other'
    });
  }
  const before = w.inspect();

  const result = await w.reserve(data);

  expect(['refused', 'conflict']).toContain(result.state);
  expect(result.reservation).toBeUndefined();
  expect(w.inspect()).toEqual(before);
  expect(w.operations).toEqual([]);
});

test('treats only a close as busy for an active turn and ignores cursor movement in its revision', async () => {
  const w = await windowFixture();
  const row = w.inspect();
  const data = await w.approve();
  const open = await w.windows.handle('inspect', {
    ...windowTarget(row, 'input'),
    workspace_id: ''
  });
  const closing = await w.windows.handle('inspect', windowTarget(row));
  writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', {
    ...row,
    cursor: row.cursor + 1
  });

  const answer = await w.reserve(data);

  expect(open).toMatchObject({
    busy: false,
    workspace_id: workspaceSlug(ROOT)
  });
  expect(closing.busy).toBe(true);
  expect(answer).toMatchObject({
    state: 'reserved',
    held_control: windowDigest(w.inspect())
  });
});

test('keeps an unconfirmed Worker action and releases only its own refused reservation', async () => {
  const w = await windowFixture();
  w.draft(true);
  writeHubRecord(hubAttemptDirectory(ROOT, ID), 'control.json', {
    ...w.inspect(),
    request: { operation: 'enter', request_id: 'old' }
  });
  const input = await w.approve({ operation: 'input' });
  const denied = await w.reserve(input);
  const data = await w.approve({ request_id: 'e'.repeat(64) });

  const answer = await w.reserve(data);

  expect([denied.state, answer.state]).toEqual(['busy', 'busy']);
  expect(answer.reservation).toBeUndefined();
  expect(w.inspect().request.request_id).toBe('old');
  expect(w.windows.blocked({ attempt_id: ID })).toBe(false);
  expect(w.operations).toEqual([]);
});

test('blocks queued observation, pause, close and resume while draining a prior observation', async () => {
  const w = await windowFixture();
  const barrier = w.delayObservation();
  const before = w.inspect();
  const reading = w.worker.observe(ID);
  await barrier.started.wait;
  const data = await w.approve();

  const reserving = w.reserve(data);
  await vi.waitFor(() =>
    expect(w.windows.blocked({ attempt_id: ID })).toBe(true)
  );
  const blocked = [
    {},
    { pause: true },
    { close: 'completed' },
    { resume: true, person: true }
  ].map((input) => w.worker.observe(ID, input));
  barrier.end.open();
  await reading;
  const held = await reserving;

  expect(held.state).toBe('reserved');
  for (const outcome of await Promise.all(blocked)) {
    expect(outcome).toMatchObject({ ok: false, reason: 'other_operation' });
  }
  expect(w.inspect()).toEqual(before);
  expect(w.operations).toEqual([]);
});

test.each(['lookup', 'drain'])(
  'keeps a refused group release ahead of a late reserve during %s',
  async (moment) => {
    const w = await windowFixture();
    const data = await w.approve();
    const gate = barrier();
    const observation = w.delayObservation();
    const reading = moment === 'drain' ? w.worker.observe(ID) : null;
    if (reading) {
      await observation.started.wait;
    }
    const first = { ...w.state };
    if (moment === 'lookup') {
      w.adapter.mockImplementationOnce(async () => {
        await gate.wait;
        return { ok: true, version: 1, window_request: first };
      });
    }
    const late = w.reserve(data);
    if (reading) {
      await vi.waitFor(() =>
        expect(w.windows.blocked({ attempt_id: ID })).toBe(true)
      );
    }
    Object.assign(w.state, {
      stage: 'finishing',
      result: { status: 'refused' }
    });

    const done = await w.windows.handle('finish', {
      ...data,
      reservation: null,
      result: w.state.result
    });
    gate.open();
    observation.end.open();
    await reading;
    const reply = await late;
    w.restart();

    expect(done.state).toBe('finished');
    expect(reply.reservation).toBeUndefined();
    expect((await w.windows.handle('status', data)).state).toBe('finished');
    expect(w.windows.blocked({ attempt_id: ID })).toBe(false);
    expect(w.operations).toEqual([]);
  }
);

test.each(['checking', 'applying', 'reserved', 'reserving', 'unavailable'])(
  'holds through %s across restart even after expiry',
  async (stage) => {
    const w = await windowFixture();
    const data = await w.approve({ expires: Date.now() / 1000 + 60 });
    const held = await w.reserve(data);
    w.state.stage = stage;
    w.state.down = stage === 'unavailable';
    w.restart();
    vi.spyOn(Date, 'now').mockReturnValue((data.expires + 5) * 1000);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    await w.windows.recover();
    const reply = await w.windows.handle('status', data);

    expect(reply).toMatchObject({
      ...held,
      state: 'reserved',
      quiescent: true
    });
    expect((await w.worker.observe(ID, { pause: true })).reason).toBe(
      'other_operation'
    );
    expect(w.wake).not.toHaveBeenCalled();
    expect(w.operations).toEqual([]);
  }
);

test.each(['closed', 'still open', 'already finished'])(
  'settles %s once and retries only the lost acknowledgement after restart',
  async (ending) => {
    const w = await windowFixture();
    const data = await w.approve();
    const held = await w.reserve(data);
    const result =
      ending === 'closed'
        ? { status: 'done', closed_by: 'user' }
        : { status: 'uncertain' };
    Object.assign(w.state, {
      stage: ending === 'already finished' ? 'finished' : 'finishing',
      result,
      lose_ack: true
    });
    w.restart();

    await w.windows.recover();
    w.restart();
    w.state.lose_ack = false;
    await w.windows.recover();
    const replay = await w.windows.handle('finish', {
      ...data,
      reservation: held.reservation,
      result
    });
    const next = await w.reserve(
      await w.approve({ request_id: 'f'.repeat(64) })
    );

    expect(replay.state).toBe('finished');
    expect(next.state).toBe('reserved');
    expect(w.sent).toEqual(
      ending === 'already finished'
        ? []
        : Array(2).fill([data.binding, windowDigest(result), 'finished'])
    );
    expect(w.wake).toHaveBeenCalledTimes(1);
    expect(w.operations).toEqual([]);
    expect(
      w.windows.blocked({ bead_id: 'UI-2', session_id: 'elsewhere' })
    ).toBe(false);
  }
);

test('retains a live input until both sides can exclude late delivery', async () => {
  const w = await windowFixture();
  const data = await w.approve({ operation: 'input' });
  await w.reserve(data);
  Object.assign(w.state, {
    stage: 'checking',
    live: true,
    input_gen: 3,
    effect: { processed: false, input_gen: 3 }
  });
  w.restart();
  const before = w.inspect();
  const dir = hubAttemptDirectory(ROOT, ID);

  await w.windows.recover();
  const late = await w.windows.handle('status', data);
  w.state.input_gen++;
  writeHubRecord(dir, 'control.json', { ...before, cursor: 999 });
  await w.windows.recover();
  const changed = await w.windows.handle('status', data);
  writeHubRecord(dir, 'control.json', before);
  await w.windows.recover();

  expect(late).toMatchObject({ state: 'reserved', quiescent: true });
  expect(changed.state).toBe('reserved');
  expect(changed.quiescent).toBeUndefined();
  expect((await w.windows.handle('status', data)).state).toBe('finished');
  expect(w.sent).toHaveLength(1);
  expect(w.operations).toEqual([]);
});

test('releases a request only the hub still holds and repeats the refused operation once', async () => {
  const w = await windowFixture();
  await w.approve();
  Object.assign(w.state, {
    orphan: true,
    stage: 'finishing',
    result: { status: 'refused' }
  });

  await w.worker.observe(ID, { enter: 'parked' });
  const refused = [...w.operations];
  await w.worker.observe(ID);
  await w.worker.observe(ID);

  expect(refused).toEqual([]);
  expect(w.operations).toEqual(['enter']);
  expect(w.sent.map(([, , state]) => state)).toEqual(['finished']);
});

test('repeats the refused operation when the hub finishes its own release during the lookup', async () => {
  const w = await windowFixture();
  await w.approve();
  Object.assign(w.state, {
    orphan: true,
    resends: true,
    stage: 'finishing',
    result: { status: 'refused' }
  });

  await w.worker.observe(ID, { enter: 'parked' });
  await w.worker.observe(ID);
  await w.worker.observe(ID);

  expect(w.operations).toEqual(['enter']);
  expect(w.sent[0]).toEqual(['finish', null, 'finished']);
});

test('reserves every window of one issue when a person closes their shared tab', async () => {
  const w = await windowFixture();
  const next = { session_id: 'other-session', pane: 'other-pane' };
  w.queue.appendAttempt(ROOT, {
    expected_revision: w.queue.snapshot(ROOT).revision,
    attempt: /** @type {any} */ ({
      ...w.queue.snapshot(ROOT).attempts[ID],
      attempt_id: 'next',
      session_id: next.session_id,
      interactive: { pane_id: next.pane, mux: 'herdr' },
      started_at: Date.now() + 1
    })
  });
  const dir = hubAttemptDirectory(ROOT, 'next');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = { ...w.inspect(), ...next, attempt_id: 'next' };
  writeHubRecord(dir, 'control.json', current);
  const group = [
    { row: current, inactive: false },
    { row: w.inspect(), inactive: true }
  ];
  const states = [];

  for (const { row, inactive } of group) {
    const base = windowTarget(row, 'close-tab');
    const target = {
      ...base,
      attempt_id: row.attempt_id,
      session_id: row.session_id,
      target: { ...base.target, pane: row.pane }
    };
    const { revision } = await w.windows.handle('inspect', target);
    const data = {
      ...target,
      request_id: 'b'.repeat(64),
      revision,
      source: 'user',
      receipt: 'callback-7',
      fingerprint: 'd'.repeat(64),
      inactive,
      expires: Date.now() / 1000 + 120
    };
    Object.assign(w.state, {
      request: originalRequest(data),
      stage: 'reserving'
    });
    states.push((await w.windows.handle('reserve', data)).state);
  }

  expect(states).toEqual(['reserved', 'reserved']);
  expect(w.operations).toEqual([]);
});

test('holds only the past attempt whose leftover window is being closed', async () => {
  const w = await windowFixture();
  w.queue.appendAttempt(ROOT, {
    expected_revision: w.queue.snapshot(ROOT).revision,
    attempt: /** @type {any} */ ({
      ...w.queue.snapshot(ROOT).attempts[ID],
      attempt_id: 'next',
      session_id: 'other-session',
      interactive: { pane_id: 'other-pane', mux: 'herdr' },
      started_at: Date.now() + 1
    })
  });
  const target = windowTarget(w.inspect());
  const inspection = await w.windows.handle('inspect', target);
  const data = {
    ...target,
    request_id: 'b'.repeat(64),
    revision: inspection.revision,
    source: 'user',
    receipt: 'callback-7',
    fingerprint: 'd'.repeat(64),
    inactive: true,
    expires: Date.now() / 1000 + 120
  };
  w.state.request = originalRequest(data);

  const held = await w.reserve(data);

  expect(inspection).toMatchObject({ state: 'inactive', busy: false });
  expect(held.state).toBe('reserved');
  expect(w.windows.blocked({ attempt_id: ID })).toBe(true);
  expect(
    w.windows.blocked({
      attempt_id: 'next',
      bead_id: BEAD,
      session_id: 'other-session'
    })
  ).toBe(false);
});

test('keeps a damaged private reservation fenced without blocking a different issue', async () => {
  const w = await windowFixture();
  const data = await w.approve();
  await w.reserve(data);
  const dir = path.join(workspaceStateDir(ROOT), 'window-requests');
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const modes = [fs.statSync(dir).mode & 0o777, fs.statSync(file).mode & 0o777];
  fs.writeFileSync(file, '{');
  w.queue.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { session_id: null }
  });
  w.restart();

  await w.windows.recover();
  const result = await w.worker.observe(ID, { close: 'completed' });

  expect(modes).toEqual([0o700, 0o600]);
  expect(result.reason).toBe('other_operation');
  expect(w.windows.blocked({ bead_id: BEAD })).toBe(true);
  expect(
    w.windows.blocked({ attempt_id: 'x', bead_id: 'UI-2', session_id: null })
  ).toBe(false);
  expect(w.operations).toEqual([]);
});

test('rechecks the session after hub admission without transferring a claim to its replacement', async () => {
  const w = await windowFixture();
  const data = await w.approve();
  const gate = barrier();
  w.adapter.mockImplementationOnce(async () => {
    await gate.wait;
    return { ok: true, version: 1, window_request: w.state };
  });

  const waiting = w.reserve(data);
  w.queue.updateAttempt(ROOT, {
    attempt_id: ID,
    patch: { session_id: 'replaced' }
  });
  gate.open();
  const answer = await waiting;

  expect(answer.state).toBe('refused');
  expect(w.windows.blocked({ attempt_id: ID })).toBe(false);
  expect(w.operations).toEqual([]);
});

test('rejects forged status, result and token without releasing a reservation', async () => {
  const w = await windowFixture();
  const data = await w.approve();
  const held = await w.reserve(data);
  Object.assign(w.state, { stage: 'finishing', result: { status: 'refused' } });

  const changed = await w.windows.handle('status', {
    ...data,
    receipt: 'other'
  });
  const wrong = await w.windows.handle('finish', {
    ...data,
    reservation: 'wrong',
    result: w.state.result
  });
  const forged = await w.windows.handle('finish', {
    ...data,
    reservation: held.reservation,
    result: { status: 'done', closed_by: 'user' }
  });
  const current = await w.windows.handle('status', data);

  expect([changed, wrong, forged].map((reply) => reply.state)).toEqual([
    'refused',
    'refused',
    'refused'
  ]);
  expect(current).toMatchObject(held);
  expect(w.wake).not.toHaveBeenCalled();
});

test.each(['matching', 'other receipt', 'other operation'])(
  'admits a paused Telegram decision only for its answer reservation (%s)',
  async (kind) => {
    const w = await telegramAnswer();
    const data = await proposed(
      w.windows,
      w.inspect(),
      kind === 'other operation' ? 'input' : 'answer',
      { receipt: kind === 'other receipt' ? 'different' : w.data.receipt }
    );
    w.handoff.request = originalRequest(data);
    const held = await w.windows.handle('reserve', data);
    expect(held.state).toBe('reserved');

    const reply = await w.send();

    expect(reply?.accepted).toBe(kind === 'matching');
    if (kind === 'matching') {
      expect(w.status()?.accepted).toBe(true);
    } else {
      expect(w.status()).toBeNull();
    }
    expect(w.answers()).toEqual([]);
  }
);

test('Claude 한도는 창을 조작하지 않고 현재 관찰에서만 알린다', async () => {
  const { restore, current, operations, draft } = fixture('claude');
  const worker = restore();
  current.state = 'limited';
  current.limit = {
    source: 'rejected',
    reset_at: '2027-01-01T12:00:00Z',
    resume_at: null
  };

  const observed = await worker.observe(ID);
  draft(true);
  const stale = await worker.observe(ID);

  expect(observed).toMatchObject({
    limited: { resets_at: Date.UTC(2027, 0, 1, 12) }
  });
  expect(stale).not.toHaveProperty('limited');
  expect(operations).toEqual([]);
});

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
      permission: {
        key: PERMISSION_DIALOG.question_id,
        event_id: PERMISSION_DIALOG.event_id,
        fingerprint: PERMISSION_DIALOG.fingerprint
      },
      // An idle row would let the scheduler settle the unfinished turn.
      state: 'running',
      commands_stopped: false
    });
    expect(inspect()).toMatchObject(working);
    expect(inspect().permission).toBeUndefined();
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
  const handoff = /** @type {any} */ ({ stage: 'reserving' });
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
    if (op === 'status' && input.window_request) {
      return { ok: true, version: 1, window_request: handoff };
    }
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
      windows: service.windows,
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
    windows: service.windows,
    handoff,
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

describe('an action chosen in an issue thread (UI-n22x)', () => {
  const PERSON = '48';
  const PR_URL = 'https://github.com/example/repo/pull/7';
  const LABELS = { retry: '재시도', session: '세션에서 이어가기' };
  const FAILED = {
    state: 'failed',
    started_at: 100,
    finished_at: 200,
    exit_code: 1,
    failure: {
      code: 'script_failed',
      fingerprint: 'f',
      detail: '',
      interrupted: false,
      summary: 'relay request exhausted'
    }
  };
  /** @type {{ dispose: () => void }[]} */
  const made_fixtures = [];
  beforeEach(() => () => {
    vi.restoreAllMocks();
    __resetWorkerAttachmentsForTest();
    for (const made of made_fixtures.splice(0)) {
      made.dispose();
    }
  });

  /**
   * One issue of each kind of halt, as its queue holds it, and what the Worker
   * told of it.
   *
   * @type {Record<string, (repo_id: string) => { queue: Record<string, any>, notice: [string, Record<string, any>] }>}
   */
  const HALTED = {
    deploy: (repo_id) => ({
      notice: [
        'needsHuman',
        {
          failure_class: '배포 실패',
          reason: 'cleanup_failed:script_failed'
        }
      ],
      queue: {
        pr_wait: [
          {
            bead_id: BEAD,
            added_at: 1,
            pr_url: PR_URL,
            head_ref: BEAD,
            merge_sha: MERGE_SHA,
            cleanup_cursor: 'repo_operations',
            cleanup_target_sha: MERGE_SHA,
            cleanup_head_sha: HEAD_SHA
          }
        ],
        cleanup_failed: {
          [BEAD]: {
            step: 'repo_operations',
            reason: 'script_failed',
            at: 300,
            deploy_operation_id: 'halted'
          }
        },
        repo_operations: {
          halted: operationRecord({
            repo_id,
            subjects: [{ bead_id: BEAD, merged_sha: MERGE_SHA }],
            effective_base_sha: MERGE_SHA,
            target_sha: MERGE_SHA,
            script_blob_sha: DEPLOY_BLOB,
            ...FAILED
          })
        }
      }
    }),
    branch: () => ({
      notice: [
        'needsHuman',
        { failure_class: '정리 중단', reason: 'worktree_dirty' }
      ],
      queue: {
        pr_wait: [
          {
            bead_id: BEAD,
            added_at: 1,
            pr_url: PR_URL,
            head_ref: BEAD,
            merge_sha: MERGE_SHA,
            cleanup_cursor: 'branch_cleanup',
            cleanup_target_sha: MERGE_SHA,
            cleanup_head_sha: HEAD_SHA
          }
        ],
        cleanup_failed: {
          [BEAD]: {
            step: 'branch_cleanup',
            reason: 'worktree_dirty',
            at: 300
          }
        }
      }
    }),
    check: (repo_id) => ({
      notice: [
        'hold',
        { failure_class: '머지 전 검증 실패', reason: 'script_failed' }
      ],
      queue: {
        auto_merge: true,
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: BEAD,
            status: 'done',
            repo: repo_id,
            target_base: 'main',
            base_oid: BASE_SHA
          })
        },
        pr_wait: [
          { bead_id: BEAD, added_at: 1, pr_url: PR_URL, head_ref: BEAD }
        ],
        completion_intents: {
          [BEAD]: {
            target_base: 'main',
            phase: 'holding',
            subject: {
              role: 'root',
              bead_id: BEAD,
              pr_url: PR_URL,
              head_sha: HEAD_SHA,
              base_sha: BASE_SHA,
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null,
            hold: {
              class: 'pre_merge_hold',
              cause: 'verify_failure',
              reason: 'script_failed',
              summary: null,
              operation_id: 'halted',
              log_path: null,
              head_sha: HEAD_SHA,
              base_sha: BASE_SHA,
              at: 300,
              comment_at: 300
            }
          }
        },
        repo_operations: { halted: preMergeCheck(repo_id, FAILED) }
      }
    }),
    seat: (repo_id) => ({
      notice: ['needsHuman', { reason: 'seat_wait_expired:halted' }],
      queue: {
        pr_wait: [
          { bead_id: BEAD, added_at: 1, pr_url: PR_URL, head_ref: BEAD }
        ],
        repo_operations: {
          halted: preMergeCheck(repo_id, {
            state: 'cancelled',
            cancellation_reason: 'seat_wait_expired',
            finished_at: 200
          })
        }
      }
    }),
    landing: (repo_id) => ({
      notice: ['needsHuman', { failure_class: '착지 실패', reason: 'x' }],
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: BEAD,
            status: 'failed',
            cause: 'quickfix_landing_failed:script_failed',
            repo: repo_id,
            target_base: 'main',
            quickfix_lane: true,
            finished_at: 250,
            quickfix_landing: {
              cursor: 'repo_operations',
              reason: 'script_failed',
              deploy_operation_id: 'halted',
              head_sha: MERGE_SHA
            }
          })
        },
        repo_operations: {
          halted: operationRecord({
            repo_id,
            subjects: [{ bead_id: BEAD, merged_sha: MERGE_SHA }],
            effective_base_sha: MERGE_SHA,
            target_sha: MERGE_SHA,
            script_blob_sha: DEPLOY_BLOB,
            ...FAILED
          })
        }
      }
    }),
    discard: () => ({
      notice: [
        'needsHuman',
        { failure_class: '폐기 실패', reason: 'push_failed' }
      ],
      queue: {
        discard_operations: {
          gone: {
            operation_id: 'gone',
            kind: 'discard',
            bead_id: BEAD,
            attempt_id: 'UI-1-1',
            phase: 'backup_verified',
            mode: 'unmerged',
            source_snapshot: {},
            requested_at: 5,
            last_error: 'push_failed',
            failed_at: 10
          }
        }
      }
    }),
    question: (repo_id) => ({
      notice: ['awaitingUser', { awaiting_user: 'pick', reason: 'pick' }],
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: BEAD,
            status: 'parked',
            repo: repo_id,
            finished_at: 250,
            cause_detail: { awaiting_user: 'pick' }
          })
        }
      }
    })
  };

  /**
   * @param {string} repo_id
   * @param {Record<string, any>} fields
   */
  function preMergeCheck(repo_id, fields) {
    return operationRecord({
      repo_id,
      kind: 'verify',
      subjects: [{ bead_id: BEAD, merged_sha: HEAD_SHA }],
      effective_base_sha: BASE_SHA,
      target_sha: HEAD_SHA,
      verify_head_sha: HEAD_SHA,
      verify_head_shas: [HEAD_SHA],
      verify_stage: 'pre_merge',
      script_path: 'repo-ops/script/verify',
      script_blob_sha: VERIFY_BLOB,
      ...fields
    });
  }

  /**
   * A halted issue on issue threads, with the Worker's own store, forced
   * requests, repository operations and windows, and the hub that already
   * confirmed who pressed which button. Only git, the scripts and the terminal
   * are stand-ins.
   *
   * @param {string} kind
   * @param {{ queue?: (fields: Record<string, any>) => void, processes?: any[], git?: any, worktree?: any }} [options]
   */
  async function haltedIssue(kind, options = {}) {
    const boundary = {
      version: 1,
      workspace_id: 'repo-1',
      epoch: 'one',
      history_seq: 0,
      hub_seq: 1,
      relay_connected: true,
      reconciled: true,
      state: 'active'
    };
    vi.stubEnv('DISCORD_USER_ID', PERSON);
    /** The events the hub reserved an answer on, by id. */
    const events = new Map();
    /** @type {import('./worker-session.js').WorkerHub} */
    const hub = async (op, input) => {
      if (op === 'delivery-status') {
        return {
          ...boundary,
          mode: 'discord_only',
          ok: true,
          events: [events.get(input.id)].filter(Boolean)
        };
      }
      if (op === 'get') {
        return { ok: true, event: events.get(input.id) };
      }
      throw new Error('unexpected ' + op);
    };
    const halted = HALTED[kind];
    const made = createRepoForceFixture({
      declares: ['check', 'seat'].includes(kind) ? ['verify'] : ['deploy'],
      processes: options.processes,
      git: options.git,
      worktree: options.worktree,
      queue: (workspace) => {
        const { queue } = halted(workspace);
        options.queue?.(queue);
        return queue;
      },
      beads: {
        [BEAD]:
          kind === 'landing'
            ? {
                status: 'resolved',
                route: 'quick_fix',
                metadata: { impl_review: `approve:self@${MERGE_SHA}` }
              }
            : {
                status: 'resolved',
                spec_id: 'docs/specs/one.md',
                metadata: { pr_url: PR_URL }
              }
      },
      prs: {
        7: ['check', 'seat'].includes(kind)
          ? {}
          : { state: 'MERGED', merge_sha: MERGE_SHA, merged_sha: MERGE_SHA }
      },
      options: () => ({
        hub,
        notify: {
          enabled: () => false,
          needsHuman: async () => {},
          hold: async () => {},
          awaitingUser: async () => {}
        }
      })
    });
    made_fixtures.push(made);
    const { workspace } = made;
    /** The windows the hub's terminal opened, by their marker. */
    const terminal =
      /** @type {{ opened: string[][], panes: any[], fails: string|null, opening?: () => void }} */ ({
        opened: [],
        panes: [],
        fails: null
      });
    /** @param {string[]} args */
    async function runSessionHub(args) {
      const marker = args[args.indexOf('--marker-option') + 1];
      const key = args[args.indexOf('--marker-value') + 1];
      const at = terminal.panes.find(
        (row) => row.marker === marker && row.key === key
      );
      if (args[0] === 'find') {
        return hubReply(at ? { found: true, ...at.place } : { found: false });
      }
      if (args[0] === 'alive') {
        return hubReply({ alive: 'alive' });
      }
      if (args[0] !== 'open') {
        throw new Error('unexpected ' + args[0]);
      }
      terminal.opened.push(args);
      terminal.opening?.();
      if (terminal.fails) {
        return hubReply({ code: terminal.fails }, 2);
      }
      const place = {
        tmux_session: args[args.indexOf('--session') + 1],
        pane: '%' + terminal.opened.length,
        window: args[args.indexOf('--window-name') + 1]
      };
      terminal.panes.push({ marker, key, place });
      return hubReply({ status: 'launched', ...place });
    }

    /**
     * Give a server its own launchers over the terminal above, and make it the
     * one of the workspace.
     *
     * @param {any} server
     */
    function withWindows(server) {
      const { runtime, store } = server;
      __registerWorkerAttachmentForTest(workspace, server.att);
      const launch = {
        getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
        existsSync: () => false,
        bd: made.bd,
        runSessionHub,
        resolveClaude: () => '/usr/local/bin/claude',
        resolveRunner: () => '/usr/local/bin/claude',
        launchFlags: () => [],
        statFile: () => ({ mtimeMs: 0 }),
        sessionRefOptions: { home_dir: path.join(made.dir, 'home') }
      };
      runtime.failureConversation = createFailureConversationLauncher({
        resolveSession: createResolveSession({
          ...launch,
          registeredRoots: () => [workspace],
          bd: { readIssue: (_ws, id) => made.bd.readIssue(id) },
          store
        }),
        snapshot: store.snapshot,
        getConfig: launch.getConfig
      });
      runtime.directionInquiry = createDirectionInquiry(
        /** @type {any} */ ({
          ...launch,
          bd: {
            readIssue: (/** @type {string} */ _ws, /** @type {string} */ id) =>
              made.bd.readIssue(id)
          },
          store,
          notifier: {},
          readAttempt: (/** @type {string} */ ws, /** @type {string} */ id) =>
            store.snapshot(ws).attempts[id] ?? null
        })
      );
      return server;
    }
    withWindows(made);
    made.att.noticeOwner.setBoundary({ ...boundary, root_dir: workspace });
    const [method, input] = halted(workspace).notice;
    await /** @type {any} */ (made.att.noticeOwner.notifier)[method]({
      bead_id: BEAD,
      ...input
    });
    const told = made.att.historyFeed
      .read({ limit: 200 })
      .events.find((event) => event.kind === 'notice_request');
    const key = String(told?.refs.notice_key);
    let replies = 100;

    /**
     * What the hub sends once it reserved a pressed button.
     *
     * @param {'retry'|'session'} action
     * @param {Record<string, any>} [patch]
     */
    function click(action, patch = {}) {
      replies += 1;
      const data = {
        root_dir: workspace,
        event_id: createHash('sha256')
          .update(key + replies)
          .digest('hex'),
        reply_id: String(replies),
        key,
        action,
        text: LABELS[action],
        bead_id: BEAD,
        attempt_id: null,
        action_key: 'action',
        question_state: 'open',
        window_id: 'worker:' + 'd'.repeat(64),
        session_id: null,
        generation: null,
        user_id: PERSON,
        message_id: '47',
        thread_id: '46',
        failure_id: null,
        operation: null,
        ...patch
      };
      events.set(data.event_id, {
        id: data.event_id,
        kind: 'worker',
        key: data.key,
        window_id: data.window_id,
        session_id: null,
        generation: null,
        question_state: 'open',
        discord: 'sent',
        discord_id: data.message_id,
        thread_id: data.thread_id,
        delivery_mode: 'discord_only',
        answer: 'waiting',
        reply: 'unknown',
        reply_id: data.reply_id,
        reply_user_id: PERSON,
        reply_text_sha256: createHash('sha256').update(data.text).digest('hex'),
        reply_current: true,
        action_key: data.action_key,
        attempt_id: null,
        bead_id: BEAD,
        worker: {
          root_dir: workspace,
          bead_id: BEAD,
          action_key: data.action_key
        }
      });
      return data;
    }
    /**
     * @param {any} data
     * @param {any} [server]
     */
    const send = (data, server = made) =>
      server.att.workerDelivery.reply(JSON.parse(JSON.stringify(data)));
    /**
     * @param {any} data
     * @param {any} [server]
     */
    const ask = ({ event_id, reply_id }, server = made) =>
      server.att.workerDelivery.replyStatus({
        root_dir: workspace,
        event_id,
        reply_id
      });
    /** The answer once this process is done with the click. */
    const settled = async (/** @type {any} */ data, server = made) => {
      await vi.waitFor(() =>
        expect(ask(data, server)?.accepted).toEqual(expect.any(Boolean))
      );
      return ask(data, server);
    };
    return {
      ...made,
      kind,
      terminal,
      key,
      click,
      send,
      ask,
      settled,
      runtime: made.runtime,
      /** The server after a restart, over what the last one left on disk. */
      restart: () => withWindows(made.restart()),
      /** Keep what the disk holds now, as a server killed right here leaves it. */
      kill() {
        const dir = made.dir + '-killed';
        // The receipts are read only from private files and folders.
        execFileSync('cp', ['-Rp', made.dir, dir]);
        made_fixtures.push({
          dispose: () => fs.rmSync(dir, { recursive: true, force: true })
        });
        return () => {
          vi.stubEnv('XDG_STATE_HOME', dir);
          return withWindows(made.restart());
        };
      }
    };
  }

  /** What the hub is told while nobody knows yet. */
  const pending = (/** @type {any} */ { event_id, reply_id }) => ({
    event_id,
    reply_id
  });

  /**
   * Another issue's check that holds the repository until its process ends.
   *
   * @param {Record<string, any>} fields
   */
  function busy(fields) {
    fields.repo_operations.busy = {
      ...preMergeCheck(fields.repo_operations.halted.repo_id, {
        subjects: [{ bead_id: 'UI-9', merged_sha: LATER_SHA }],
        effective_base_sha: MERGE_SHA,
        target_sha: LATER_SHA,
        verify_head_sha: LATER_SHA,
        verify_head_shas: [LATER_SHA]
      }),
      state: 'running',
      started_at: 100,
      process_identity: { pid: 600, pgid: 600, started_at: 100 }
    };
  }
  const BUSY = { queue: busy, processes: [{ pid: 600, started_at: 100 }] };

  test.each([
    ['deploy', 'deploy'],
    ['check', 'verify'],
    ['seat', 'verify'],
    ['landing', 'deploy']
  ])(
    'runs what stopped once for a retry of the halt %s, however often the answer comes',
    async (kind, script) => {
      const issue = await haltedIssue(kind);
      const data = issue.click('retry');

      await issue.send(data);
      const first = await issue.settled(data);
      const second = await issue.send(data);

      expect(first).toEqual({
        event_id: data.event_id,
        reply_id: data.reply_id,
        accepted: true
      });
      expect(second).toEqual(first);
      expect(issue.runs.map((run) => run.kind)).toEqual([script]);
      expect(issue.runs[0].operation_id).not.toBe('halted');
    }
  );

  test.each([
    ['finishes', true],
    ['stops again', false]
  ])(
    'counts a stopped cleanup without a script as started when it %s',
    async (_how, ok) => {
      const removeCompleted = vi.fn(async () => ({
        ok,
        removed: ok,
        reason: ok ? null : 'worktree_dirty',
        worktree_removed: ok,
        branch_removed: ok
      }));
      const issue = await haltedIssue('branch', {
        worktree: { removeCompleted }
      });
      const data = issue.click('retry');

      await issue.send(data);
      const first = await issue.settled(data);
      const again = await issue.send(data);

      expect(first?.accepted).toBe(true);
      expect(again).toEqual(first);
      expect(removeCompleted).toHaveBeenCalledTimes(1);
      expect(issue.queue().done.map((row) => row.bead_id)).toEqual(
        ok ? [BEAD] : []
      );
    }
  );

  test.each(['deploy', 'check', 'landing'])(
    'names the request of a retry of %s on the run it started and on the history',
    async (kind) => {
      const issue = await haltedIssue(kind);
      const data = issue.click('retry');
      await issue.send(data);
      await issue.settled(data);

      const { force_requests, repo_operations } = issue.queue();
      const [request] = Object.values(force_requests);
      const line = await vi.waitFor(() => {
        const found = [
          ...issue.att.historyFeed.timeline.readTimeline(BEAD),
          ...issue.att.historyFeed.read({ limit: 200 }).events
        ].find(
          (/** @type {any} */ entry) =>
            entry.force?.request_id === request.request_id
        );
        expect(found).toBeDefined();
        return /** @type {any} */ (found);
      });

      expect(repo_operations[issue.runs[0].operation_id].force_request).toBe(
        request.request_id
      );
      expect(line.force).toMatchObject({
        actor: { kind: 'click' },
        outcome: 'started',
        notes: [expect.stringContaining('Discord')]
      });
    }
  );

  describe('after the server was killed', () => {
    test.each(
      /** @type {[string, string, (issue: any, kill: () => void) => void, boolean|undefined][]} */ ([
        [
          'before its request was on record',
          'deploy',
          ({ store }, kill) => {
            const open = store.openForceRequest;
            vi.spyOn(store, 'openForceRequest').mockImplementation(
              (...args) => {
                kill();
                return open(...args);
              }
            );
          },
          false
        ],
        [
          'before it confirmed its halt',
          'check',
          ({ store }, kill) => {
            const open = store.openForceRequest;
            vi.spyOn(store, 'openForceRequest').mockImplementation(
              (...args) => {
                const opened = open(...args);
                kill();
                return opened;
              }
            );
          },
          false
        ],
        ...['deploy', 'check'].map((kind) => [
          'while it was about to start',
          kind,
          (/** @type {any} */ { store }, /** @type {() => void} */ kill) => {
            const record = store.recordForceStep;
            vi.spyOn(store, 'recordForceStep').mockImplementation(
              (/** @type {any[]} */ ...args) => {
                const recorded = record(...args);
                if (args[2].step === 'confirm:halt') {
                  kill();
                }
                return recorded;
              }
            );
          },
          undefined
        ]),
        ...['deploy', 'check'].map((kind) => [
          'right after it started',
          kind,
          (/** @type {any} */ { store }, /** @type {() => void} */ kill) => {
            const update = store.updateForceRequest;
            vi.spyOn(store, 'updateForceRequest').mockImplementation(
              (/** @type {any[]} */ ...args) => {
                if (args[2].state === 'done') {
                  kill();
                }
                return update(...args);
              }
            );
          },
          true
        ])
      ])
    )(
      'says of a retry cut off %s (%s) only what is certain, and starts nothing by being asked',
      async (_when, kind, cut, accepted) => {
        const issue = await haltedIssue(kind);
        /** @type {(() => any)|null} */
        let revive = null;
        cut(issue, () => {
          revive ??= issue.kill();
        });
        const data = issue.click('retry');
        await issue.send(data);
        await issue.settled(data);
        await vi.waitFor(() => expect(revive).not.toBeNull());
        const ran = issue.runs.length;

        const server = /** @type {() => any} */ (/** @type {any} */ (revive))();
        const first = issue.ask(data, server);
        await server.handler.drain();
        await server.att.repoOperationCoordinator.reconcile(issue.workspace);
        const again = await issue.send(data, server);

        expect(first?.accepted).toBe(accepted);
        expect(again).toEqual(first);
        expect(ran).toBe(1);
        expect(issue.runs).toHaveLength(ran);
      }
    );

    test('keeps the confirmed answer after the records it was read off are gone', async () => {
      const issue = await haltedIssue('deploy');
      const data = issue.click('retry');
      await issue.send(data);
      const known = await issue.settled(data);
      const file = queueFilePath(issue.workspace);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { halted } = saved.repo_operations;
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...saved,
          force_requests: {},
          repo_operations: { halted }
        })
      );

      const server = issue.restart();

      expect(server.queue().force_requests).toEqual({});
      expect(issue.ask(data, server)).toEqual(known);
    });

    test.each(
      /** @type {[string, (issue: any, kill: () => void) => void, boolean|undefined][]} */ ([
        [
          'before it reserved its window',
          ({ bd }, kill) => {
            const read = bd.readIssue;
            vi.spyOn(bd, 'readIssue').mockImplementation(async (...args) => {
              kill();
              return read(...args);
            });
          },
          false
        ],
        [
          'while its window opened',
          ({ terminal }, kill) => {
            terminal.opening = kill;
          },
          undefined
        ],
        [
          'right after its window was on record',
          ({ store }, kill) => {
            const record = store.recordInteractiveSession;
            vi.spyOn(store, 'recordInteractiveSession').mockImplementation(
              (/** @type {any[]} */ ...args) => {
                const recorded = record(...args);
                kill();
                return recorded;
              }
            );
          },
          true
        ]
      ])
    )(
      'says of a window cut off %s only what is certain, and opens none by being asked',
      async (_when, cut, accepted) => {
        const issue = await haltedIssue('deploy');
        /** @type {(() => any)|null} */
        let revive = null;
        cut(issue, () => {
          revive ??= issue.kill();
        });
        const data = issue.click('session');
        await issue.send(data);
        await issue.settled(data);

        const server = /** @type {() => any} */ (/** @type {any} */ (revive))();
        const first = issue.ask(data, server);
        const again = await issue.send(data, server);

        expect(first?.accepted).toBe(accepted);
        expect(again).toEqual(first);
        expect(issue.terminal.opened).toHaveLength(1);
      }
    );
  });

  describe('behind an earlier run', () => {
    test.each([
      ['deploy', false],
      ['deploy', true],
      ['check', true]
    ])(
      'says nothing yet, and yes once the retry of %s started (restart %s)',
      async (kind, restarts) => {
        const issue = await haltedIssue(kind, BUSY);
        const data = issue.click('retry');

        const sent = await issue.send(data);
        const waiting = issue.ask(data);
        const ran = issue.runs.length;
        const server = restarts ? issue.restart() : issue;
        const restarted = issue.ask(data, server);
        issue.processes.delete(600);
        await server.handler.drain();

        expect([sent, waiting, restarted]).toEqual(
          Array(3).fill(pending(data))
        );
        expect(ran).toBe(0);
        expect(issue.ask(data, server)?.accepted).toBe(true);
        expect(issue.runs).toHaveLength(1);
      }
    );

    test.each(
      /** @type {[string, boolean, (issue: any) => unknown, string|undefined, number][]} */ ([
        [
          'the card ran it',
          false,
          ({ handler }) =>
            handler.request(
              {
                request_id: 'click-on-the-card',
                target: { kind: 'cleanup', bead_id: BEAD },
                action: 'run',
                actor: CLICK
              },
              'ws'
            ),
          undefined,
          1
        ],
        [
          'it was settled by itself',
          false,
          ({ store, workspace }) =>
            store.moveToDone(workspace, { bead_id: BEAD }),
          'settled',
          0
        ],
        ...[false, true].map((restarts) => [
          'it stopped anew',
          restarts,
          (/** @type {any} */ { store, workspace }) =>
            store.recordCleanupFailure(workspace, {
              bead_id: BEAD,
              step: 'repo_operations',
              reason: 'deploy_worktree_dirty',
              deploy_operation_id: 'halted'
            }),
          'replaced',
          0
        ])
      ])
    )(
      'starts nothing for a retry when %s meanwhile (restart %s)',
      async (_what, restarts, change, outcome, runs) => {
        const key = 'UI-1:external_resume';
        const issue = await haltedIssue('deploy', {
          ...BUSY,
          queue(fields) {
            busy(fields);
            fields.interactive_sessions = {
              [key]: conversationRecord({
                bead_id: BEAD,
                kind: 'external_resume'
              })
            };
          }
        });
        const data = issue.click('retry');
        await issue.send(data);

        await change(issue);
        const server = restarts ? issue.restart() : issue;
        const stop = server.queue().cleanup_failed[BEAD];
        issue.processes.delete(600);
        await server.handler.drain();

        expect(issue.ask(data, server)).toEqual({
          ...pending(data),
          accepted: false,
          reason: expect.any(String),
          ...(outcome ? { outcome } : {})
        });
        expect(issue.runs).toHaveLength(runs);
        if (runs === 0) {
          expect(server.queue().cleanup_failed[BEAD]).toEqual(stop);
          expect(server.queue().interactive_sessions[key]).toMatchObject({
            settled_at: null
          });
        }
      }
    );

    test.each([
      ['yes once its own place in line came', false, true],
      ['no when it was taken back before that', true, false]
    ])('says %s', async (_what, cancelled, accepted) => {
      const issue = await haltedIssue('deploy');
      issue.repo.lock_held = true;
      const data = issue.click('retry');

      await issue.send(data);
      const own = () =>
        Object.entries(issue.queue().repo_operations).find(
          ([, row]) => row.force_request
        );
      await vi.waitFor(() => expect(own()?.[1].state).toBe('queued'));
      const waiting = issue.ask(data);
      if (cancelled) {
        await issue.force(
          { kind: 'repo_operation', operation_id: String(own()?.[0]) },
          'cancel'
        );
      }
      issue.repo.lock_held = false;
      await issue.att.repoOperationCoordinator.reconcile(issue.workspace);
      await issue.handler.drain();

      expect(waiting).toEqual(pending(data));
      expect(issue.ask(data)?.accepted).toBe(accepted);
      expect(issue.runs).toHaveLength(accepted ? 1 : 0);
    });
  });

  test('judges the halt after the cleanup the Worker itself is at, not before', async () => {
    const issue = await haltedIssue('deploy');
    const { store, workspace } = issue;
    vi.spyOn(issue.att.prActions, 'isInFlight').mockImplementationOnce(() => {
      store.recordCleanupFailure(workspace, {
        bead_id: BEAD,
        step: 'repo_operations',
        reason: 'deploy_worktree_dirty',
        deploy_operation_id: 'halted'
      });
      return true;
    });
    const data = issue.click('retry');

    await issue.send(data);

    expect(await issue.settled(data)).toMatchObject({
      accepted: false,
      outcome: 'replaced'
    });
    expect(issue.runs).toEqual([]);
  });

  test.each([
    ['is over by the time it starts', true, null, 0],
    ['starts', false, 'forced', 1]
  ])(
    'takes a conversation that is still open off the issue only when the retry %s',
    async (_what, moves, settled_by, runs) => {
      const issue = await haltedIssue('deploy', {
        queue(fields) {
          fields.interactive_sessions = {
            [`${BEAD}:resolve`]: conversationRecord({ bead_id: BEAD })
          };
        }
      });
      const { store, workspace } = issue;
      const looks = vi
        .spyOn(issue.att.prActions, 'isInFlight')
        .mockImplementation(() => {
          // The Worker's own cleanup came in after the first look.
          if (!moves || looks.mock.calls.length !== 2) {
            return false;
          }
          store.recordCleanupFailure(workspace, {
            bead_id: BEAD,
            step: 'repo_operations',
            reason: 'deploy_worktree_dirty',
            deploy_operation_id: 'halted'
          });
          return true;
        });
      const data = issue.click('retry');

      await issue.send(data);
      const answer = await issue.settled(data);

      expect(answer.accepted).toBe(!moves);
      expect(issue.runs).toHaveLength(runs);
      expect(
        issue.queue().interactive_sessions[`${BEAD}:resolve`].settled_by
      ).toBe(settled_by);
    }
  );

  test.each([
    [
      'past a held deployment of the issue',
      { state: 'running', execution_hold: 'deployment_unconfirmed' },
      ['deploy']
    ],
    [
      'after taking the issue off a check with a known end',
      {
        kind: 'verify',
        script_path: 'repo-ops/script/verify',
        script_blob_sha: VERIFY_BLOB,
        state: 'running',
        execution_hold: 'cleanup_unconfirmed'
      },
      ['deploy']
    ]
  ])('runs once %s and closes what was open', async (_what, held, runs) => {
    const issue = await haltedIssue('deploy', {
      queue(fields) {
        fields.interactive_sessions = {
          [`${BEAD}:resolve`]: conversationRecord({ bead_id: BEAD })
        };
        fields.repo_operations.held = {
          ...fields.repo_operations.halted,
          attempt_id: 'held-run',
          hold_reason: 'timeout_exit_124',
          exit_code: 124,
          finished_at: null,
          failure: null,
          ...held
        };
      }
    });
    if ('kind' in held) {
      showEnd(issue, 'held');
    }
    const data = issue.click('retry');

    await issue.send(data);
    const answer = await issue.settled(data);

    expect(answer.accepted).toBe(true);
    expect(issue.runs.map((run) => run.kind)).toEqual(runs);
    expect(
      issue.queue().interactive_sessions[`${BEAD}:resolve`].settled_by
    ).toBe('forced');
  });

  describe('beside somebody else', () => {
    test('never doubles the run a session asked for at the operation, whose line is another one', async () => {
      let release = () => {};
      const held = new Promise(
        (/** @type {(value?: any) => void} */ resolve) => {
          release = resolve;
        }
      );
      const reading = vi.fn();
      const issue = await haltedIssue('deploy', {
        async git(/** @type {string[]} */ args) {
          if (args[0] === 'show' && reading.getMockName() === 'on') {
            reading();
            await held;
          }
          return null;
        }
      });
      reading.mockName('on');
      const session = issue.force(
        { kind: 'repo_operation', operation_id: 'halted' },
        'run'
      );
      await vi.waitFor(() => expect(reading).toHaveBeenCalled());
      const data = issue.click('retry');

      const sent = await issue.send(data);
      release();
      const other = await session;
      await vi.waitFor(() =>
        expect(
          Object.values(issue.queue().force_requests).map((row) => row.state)
        ).toEqual(['done', 'queued'])
      );
      await issue.exit(0);
      await issue.handler.drain();

      expect(sent).toEqual(pending(data));
      expect(other.outcome).toBe('started');
      await issue.settled(data);
      expect(issue.runs).toHaveLength(1);
    });

    test('finds the retry the card asked for a moment earlier', async () => {
      const issue = await haltedIssue('deploy');
      const data = issue.click('retry');

      const [card] = await Promise.all([
        issue.handler.request(
          {
            request_id: 'click-on-the-card',
            target: { kind: 'cleanup', bead_id: BEAD },
            action: 'run',
            actor: CLICK
          },
          'ws'
        ),
        issue.send(data)
      ]);

      expect(/** @type {any} */ (card).outcome).toBe('started');
      expect(await issue.settled(data)).toMatchObject({
        accepted: false,
        outcome: 'retried'
      });
      expect(issue.runs).toHaveLength(1);
    });

    test.each([
      ['already waits', false],
      ['comes to wait right after the first look', true]
    ])(
      'leaves the turn to a retry of the card that %s',
      async (_when, later) => {
        const issue = await haltedIssue('deploy', BUSY);
        const data = issue.click('retry');
        const press = () =>
          issue.handler.request(
            {
              request_id: 'click-on-the-card',
              target: { kind: 'cleanup', bead_id: BEAD },
              action: 'run',
              actor: CLICK
            },
            'ws'
          );
        if (later) {
          vi.spyOn(issue.att.noticeOwner, 'refusalOf').mockImplementationOnce(
            async () => {
              void press();
              return null;
            }
          );
        } else {
          await press();
        }

        await issue.send(data);
        const answer = await issue.settled(data);
        issue.processes.delete(600);
        await issue.handler.drain();

        expect(answer).toMatchObject({
          accepted: false,
          reason: expect.any(String)
        });
        expect(issue.queue().force_requests['click-on-the-card'].outcome).toBe(
          'started'
        );
        expect(issue.runs).toHaveLength(1);
      }
    );

    test.each([0, 2])(
      'adopts a linked deployment on an authenticated landing retry after %i automatic refusals',
      async (rejections) => {
        const issue = await haltedIssue('landing');
        const { store, workspace } = issue;
        if (rejections) {
          const { repo, quickfix_landing: landing } =
            issue.queue().attempts['UI-1-1'];
          store.updateAttempt(workspace, {
            attempt_id: 'UI-1-1',
            patch: {
              quickfix_coverage: {
                repo: String(repo),
                bead_id: BEAD,
                attempt_id: 'UI-1-1',
                target_base: 'main',
                merged_sha: String(landing?.head_sha),
                failure_id: 'halted',
                tip_id: 'halted',
                success_id: 'later',
                state: 'rejected',
                rejections,
                ordinal: 2,
                manual: null,
                reason: 'store_busy'
              }
            }
          });
        }
        const data = issue.click('retry');
        const resume = vi.spyOn(issue.att.scheduler, 'resume');
        const { queue } = store.ensureRepoOperation(workspace, {
          operation_id: 'later',
          kind: 'deploy',
          repo_id: workspace,
          target_base: 'main',
          target_sha: LATER_SHA,
          effective_base_sha: LATER_SHA,
          script_mode: '100755',
          script_blob_sha: DEPLOY_BLOB,
          subjects: [{ bead_id: 'UI-2', merged_sha: LATER_SHA }]
        });
        store.settleRepoOperation(workspace, {
          operation_id: 'later',
          attempt_id: queue.repo_operations.later.attempt_id,
          exit_code: 0,
          signal: null
        });
        // A notice already retired by supersession cannot be pressed. Publish
        // the link at the durable first-answer boundary of this accepted click.
        const record = store.recordForceStep;
        vi.spyOn(store, 'recordForceStep').mockImplementation(
          (root, id, step) => {
            const written = record(root, id, step);
            if (step.step === HALT_CONFIRMED) {
              store.supersedeRepoOperation(workspace, {
                operation_id: 'halted',
                successor_id: 'later'
              });
            }
            return written;
          }
        );

        await issue.send(data);
        const answer = await issue.settled(data);

        expect(answer).toMatchObject({ accepted: true });
        expect(
          issue.queue().attempts['UI-1-1'].quickfix_coverage
        ).toMatchObject({
          state: 'adopted',
          rejections
        });
        expect(resume).not.toHaveBeenCalled();
        expect(issue.runs).toHaveLength(0);
      }
    );

    test('runs once when the card of a landing is pressed in the same moment', async () => {
      const issue = await haltedIssue('landing');
      const data = issue.click('retry');

      const [card] = await Promise.all([
        resumeWorkerAttempt(issue.workspace, 'UI-1-1', {}),
        issue.send(data)
      ]);

      expect(card.ok).toBe(true);
      expect(await issue.settled(data)).toMatchObject({ accepted: false });
      expect(issue.runs).toHaveLength(1);
    });

    test('runs once for two people pressing in the same moment', async () => {
      const issue = await haltedIssue('check');
      const clicks = [issue.click('retry'), issue.click('retry')];

      await Promise.all(clicks.map((data) => issue.send(data)));
      const answers = await Promise.all(
        clicks.map((data) => issue.settled(data))
      );

      expect(answers.map((answer) => answer?.accepted).sort()).toEqual([
        false,
        true
      ]);
      expect(issue.runs).toHaveLength(1);
    });

    test('leaves the click of a card drawn before the start undone', async () => {
      const issue = await haltedIssue('deploy');
      const drawn = issue.queue().revision;
      const data = issue.click('retry');
      await issue.send(data);
      await issue.settled(data);
      const { setConnWorkspace } = await import('../ws/context.js');
      const { handleWorkerCleanupRetry } =
        await import('../ws/worker-handlers.js');
      const sent = /** @type {string[]} */ ([]);
      const socket = /** @type {any} */ ({
        readyState: 1,
        OPEN: 1,
        send: (/** @type {string} */ message) => sent.push(message)
      });
      setConnWorkspace(
        socket,
        /** @type {any} */ ({ root_dir: issue.workspace, db_path: '' })
      );

      await handleWorkerCleanupRetry(
        socket,
        /** @type {any} */ ({
          id: 'press',
          type: 'worker-cleanup-retry',
          payload: { bead_id: BEAD, expected_revision: drawn }
        })
      );

      expect(JSON.parse(sent[0]).payload).toMatchObject({
        retried: false,
        reason: 'selection_changed'
      });
      expect(issue.runs).toHaveLength(1);
    });
  });

  test.each(
    /** @type {[string, 'retry'|'session', Record<string, any>][]} */ ([
      ['a hub that names no action', 'retry', { action: undefined }],
      ['an action no notice offers', 'retry', { action: 'discard' }],
      ['the name of the other button', 'retry', { text: '세션에서 이어가기' }],
      ['another person', 'retry', { user_id: '49' }],
      ['a window', 'retry', { window_id: 'window' }],
      ['another moment of the question', 'retry', { question_state: 'closed' }]
    ])
  )('turns away %s without a trace', async (_who, action, patch) => {
    const issue = await haltedIssue('deploy');
    const data = issue.click(action, patch);
    const { revision } = issue.queue();

    const answer = await issue.send(data);

    expect(answer).toEqual({
      ...pending(data),
      accepted: false,
      reason: expect.any(String)
    });
    expect(issue.ask(data)).toBeNull();
    expect(issue.queue().revision).toBe(revision);
    expect(issue.runs).toEqual([]);
  });

  test('turns away an action the halt does not offer now, and keeps saying so', async () => {
    const issue = await haltedIssue('seat');
    const data = issue.click('session');

    const answer = await issue.send(data);

    expect(answer).toEqual({
      ...pending(data),
      accepted: false,
      reason: expect.any(String)
    });
    expect(issue.ask(data, issue.restart())).toEqual(answer);
    expect(issue.terminal.opened).toEqual([]);
  });

  describe('a window that looks into the halt', () => {
    test.each(['deploy', 'check', 'question', 'discard'])(
      'opens once for %s, apart from the screen, with every switch for unasked windows off',
      async (kind) => {
        const issue = await haltedIssue(kind);
        const data = issue.click('session');

        await issue.send(data);
        const answer = await issue.settled(data);
        const again = await issue.send(data);

        expect(issue.queue().repo_ops_auto_resolve).not.toBe(true);
        expect(answer).toEqual({ ...pending(data), accepted: true });
        expect(again).toEqual(answer);
        expect(issue.terminal.opened).toHaveLength(1);
        const [open] = issue.terminal.opened;
        expect(open[open.indexOf('--session') + 1]).toBe('bdui-inquiry');
        expect(
          issue.att.historyFeed.timeline
            .readTimeline(BEAD)
            .filter(
              (/** @type {any} */ entry) =>
                entry.kind === 'user_action' &&
                entry.summary.includes('Discord')
            )
        ).toHaveLength(1);
      }
    );

    test('accepts a click that arrives after the same hold opened automatically', async () => {
      const issue = await haltedIssue('check');
      const data = issue.click('session');
      issue.store.recordInteractiveSession(
        issue.workspace,
        conversationRecord({
          bead_id: BEAD,
          automatic: true,
          launched_at: Date.now(),
          failure_class: '머지 전 검증 실패',
          conversation: {
            stop: 'verify',
            verify_hold: { pr_url: PR_URL, head_sha: HEAD_SHA }
          }
        })
      );
      const before = await issue.att.noticeOwner.actions(issue.key);

      await issue.send(data);
      const answer = await issue.settled(data);

      expect(before?.state).toBe('open');
      expect(answer).toEqual({ ...pending(data), accepted: true });
      expect(issue.terminal.opened).toEqual([]);
    });

    test('is the one already open for this halt', async () => {
      const issue = await haltedIssue('deploy');
      const first = issue.click('session');
      await issue.send(first);
      await issue.settled(first);
      const data = issue.click('session');

      await issue.send(data);

      expect((await issue.settled(data))?.accepted).toBe(true);
      expect(issue.terminal.opened).toHaveLength(1);
    });

    test.each(['open', 'waiting'])(
      'is not the one of another failure that is %s',
      async (state) => {
        const issue = await haltedIssue('deploy', {
          queue(fields) {
            const { halted } = fields.repo_operations;
            fields.repo_operations.other = {
              ...halted,
              attempt_id: 'other-run',
              subjects: [{ bead_id: 'UI-9', merged_sha: MERGE_SHA }],
              requested_at: 90
            };
            fields.pr_wait.push({ ...fields.pr_wait[0], bead_id: 'UI-9' });
            fields.cleanup_failed['UI-9'] = {
              ...fields.cleanup_failed[BEAD],
              at: 290,
              deploy_operation_id: 'other'
            };
          }
        });
        const { store, workspace } = issue;
        const repo = resolutionRoot(workspace);
        const item = /** @type {any} */ (
          resolutionItem(issue.queue(), repo, 'UI-9', 'repo_operations', null)
        );
        store.saveResolution(
          workspace,
          {
            repo,
            kind: 'deploy',
            pending: state === 'waiting' ? [item] : [],
            history: [],
            links: [],
            active:
              state === 'open'
                ? /** @type {any} */ ({
                    item,
                    provider: 'claude',
                    session_id: 'other-session',
                    opening_id: 'other-opening',
                    launched_at: 400,
                    closed: []
                  })
                : null
          },
          issue.queue().revision
        );
        if (state === 'open') {
          store.recordInteractiveSession(
            workspace,
            /** @type {any} */ (
              conversationRecord({
                bead_id: 'UI-9',
                shared_kind: 'deploy',
                opening_id: 'other-opening',
                session_id: 'other-session'
              })
            )
          );
        }
        const before = issue.queue().repo_resolutions;
        const data = issue.click('session');

        await issue.send(data);
        const view = await issue.att.noticeOwner.actions(issue.key);

        expect(view?.actions.map((action) => action.id)).toEqual(['retry']);
        expect(await issue.settled(data)).toMatchObject({ accepted: false });
        expect(issue.terminal.opened).toEqual([]);
        expect(issue.queue().repo_resolutions).toEqual(before);
      }
    );

    test.each([
      ['turned down', 'mux_refused', false],
      ['did not answer about', 'timeout', undefined]
    ])(
      'is reported for what it is when the terminal %s it',
      async (_what, code, accepted) => {
        const issue = await haltedIssue('question');
        issue.terminal.fails = code;
        const data = issue.click('session');

        await issue.send(data);
        await vi.waitFor(() => expect(issue.terminal.opened).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(issue.ask(data)?.accepted).toBe(accepted);
      }
    );
  });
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
