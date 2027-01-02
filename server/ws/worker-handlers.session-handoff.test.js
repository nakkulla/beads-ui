import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createLockManager } from '../worker/locks.js';
import { createQueueStore } from '../worker/queue-store.js';
import {
  createSessionContinue,
  createSessionFinish
} from './worker-handlers.session-finish.js';
import {
  createSessionHandoff,
  pendingSessionRows
} from './worker-handlers.session-handoff.js';

const REQUEST = { root_dir: '/repo', bead_id: 'UI-1' };
const SID = '12345678-abcd';
/** @type {string} */
let state;

beforeEach(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-handoff-'));
  vi.stubEnv('XDG_STATE_HOME', state);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(state);
});

function setup() {
  const { root_dir, bead_id } = REQUEST;
  const bead = {
    id: bead_id,
    status: 'in_progress',
    labels: /** @type {string[]} */ ([]),
    issue_type: 'task',
    metadata: /** @type {Record<string,string>} */ ({
      route: 'quick_fix',
      session_ref: `claude:${SID}@host`
    }),
    description:
      '## 출처/배경\n테스트\n## 기대 효과\n전송\n## 영향 surface와 경계\n서버\n## 검증 bundle\nnpm test\n## scope\n- server/'
  };
  const facts = {
    registry: 'dead',
    state: 'ended',
    code: 0,
    blocked: false,
    failPlace: false,
    losePlace: false,
    missingReceipt: false,
    failFreeze: false,
    frozenBy: '',
    statusFailed: false,
    statusReads: 0,
    attempts: { restore: 0, open: 0, send: 0 }
  };
  /** @type {string[]} */
  const writes = [];
  /** @type {string[]} */
  const freeze_ids = [];
  const shared = {
    readBead: async () => bead,
    in_flight: new Set(),
    realpath: (/** @type {string} */ target) => target,
    locate: () => ({
      locality: /** @type {const} */ ('local'),
      file: '/transcript',
      last_event_at: 1
    }),
    ownership: () => ({ attempts: [], interactive_sessions: {} }),
    runHub: async (
      /** @type {string[]} */ args,
      /** @type {any} */ options
    ) => {
      if (args[0] === 'direct-prerequisite') {
        const { mode, ...base } = JSON.parse(options.input);
        if (args[1] === 'status') {
          facts.statusReads++;
          if (facts.statusFailed) {
            throw new Error('status unavailable');
          }
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              ...base,
              operation: 'status',
              ok: true,
              outcome: 'in_progress',
              state: 'waiting',
              attempts: facts.attempts
            })
          };
        }
        writes.push(mode);
        freeze_ids.push(base.request_id);
        if (mode === 'freeze') {
          if (facts.failFreeze) {
            throw new Error('freeze not received');
          }
          facts.frozenBy = base.request_id;
        }
        if (mode === 'thaw' && facts.frozenBy !== base.request_id) {
          return {
            code: 1,
            stderr: '',
            stdout: JSON.stringify({ ok: false, code: 'conflict' })
          };
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ...base,
            operation: 'cancel',
            ok: true,
            outcome: 'completed',
            state:
              mode === 'freeze'
                ? 'frozen'
                : mode === 'thaw'
                  ? 'registered'
                  : 'cancelled'
          })
        };
      }
      return {
        code: facts.code,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          agent: 'claude',
          session_id: SID,
          state: facts.state,
          cwd: root_dir,
          control: 'resumable',
          dialog: null
        })
      };
    }
  };
  const locks = createLockManager();
  function boot() {
    const store = createQueueStore();
    const snapshot = () => store.snapshot(root_dir);
    const finish = createSessionFinish({ ...shared, snapshot });
    const handoff = createSessionHandoff({
      ...shared,
      snapshot,
      store,
      locks,
      blocked: () => facts.blocked,
      liveness: async () => facts.registry,
      shared: async () => false,
      resolveBase: async () => ({ repo: root_dir, base: 'a' }),
      setReceipt: async (receipt) => {
        expect(snapshot().session_handoffs[bead_id].steps).toEqual([]);
        writes.push('receipt');
        if (!facts.missingReceipt) {
          bead.metadata.quick_fix_review = receipt;
        }
      },
      worktree: async (input) => {
        if (input.apply) {
          writes.push('worktree');
        }
        return { action: 'fresh', base_oid: 'a' };
      },
      open: async () => {
        writes.push('open');
        bead.status = 'open';
      },
      place: async (input) => {
        writes.push('place');
        if (facts.losePlace) {
          throw new Error('timeout');
        }
        if (facts.failPlace) {
          return { applied: false };
        }
        return { applied: store.place(root_dir, input).ok };
      }
    });
    return { handoff, finish, snapshot, store };
  }
  return { ...boot(), boot, bead, facts, writes, shared, freeze_ids };
}

function waitingSession() {
  const env = setup();
  env.bead.status = 'open';
  env.store.registerDirectPrerequisite(
    REQUEST.root_dir,
    env.snapshot().revision,
    {
      bead_id: REQUEST.bead_id,
      round: 1,
      request_id: 'original',
      agent: 'claude',
      original_session_id: SID,
      evidence: { path: '/private/record', sha256: '1'.repeat(64) },
      prerequisites: [
        { bead_id: 'UI-2', root_dir: REQUEST.root_dir, effect: 'closed' }
      ]
    },
    { lane: 'parallel', index: 0 }
  );
  return env;
}

test.each(/** @type {const} */ (['reserved', 'unknown', 'delivered']))(
  'W4 refuses a manual transfer while the direct return is %s',
  async (state) => {
    const env = waitingSession();
    const row = env.snapshot().direct_prerequisites[REQUEST.bead_id];
    env.store.updateDirectPrerequisite(REQUEST.root_dir, row, {
      state,
      reservation_id: 'pending',
      slot: true
    });

    const result = await env.handoff(REQUEST);

    expect(result).toMatchObject({
      applied: false,
      reason: 'session_unverified'
    });
    expect(env.writes).toEqual([]);
    expect(env.facts.statusReads).toBe(0);
  }
);

/** @param {'input'|'waiting'|'attention'} state */
function requestedSession(state) {
  const env = waitingSession();
  const row = env.snapshot().direct_prerequisites[REQUEST.bead_id];
  env.store.updateDirectPrerequisite(REQUEST.root_dir, row, {
    state,
    reservation_id: 'requested'
  });
  return env;
}

test.each(
  /** @type {const} */ ([
    ['input', 'open'],
    ['attention', 'restore'],
    ['waiting', 'send']
  ])
)(
  'W4 blocks handoff in %s after a hub %s attempt',
  async (state, operation) => {
    const env = requestedSession(state);
    env.facts.attempts[operation] = 1;

    const result = await env.handoff(REQUEST);

    expect(result).toMatchObject({
      applied: false,
      reason: 'session_unverified'
    });
    expect(env.facts.statusReads).toBe(1);
    expect(env.writes).toEqual([]);
  }
);

test('W4 permits handoff after zero hub attempts', async () => {
  const env = requestedSession('input');

  const result = await env.handoff(REQUEST);

  expect(result.applied).toBe(true);
  expect(env.facts.statusReads).toBe(1);
  expect(env.writes).toEqual([
    'freeze',
    'receipt',
    'worktree',
    'place',
    'cancel'
  ]);
});

test('W4 refuses handoff when hub attempts are unknown', async () => {
  const env = requestedSession('attention');
  env.facts.statusFailed = true;

  const result = await env.handoff(REQUEST);

  expect(result).toMatchObject({
    applied: false,
    reason: 'session_unverified'
  });
  expect(env.facts.statusReads).toBe(1);
  expect(env.writes).toEqual([]);
});

test('W4 confirms a lost freeze before thawing a rejected retry', async () => {
  const env = waitingSession();
  env.facts.failFreeze = true;
  await env.handoff(REQUEST);
  const freeze =
    env.snapshot().direct_prerequisites[REQUEST.bead_id].handoff_freeze;
  env.facts.failFreeze = false;
  env.facts.blocked = true;
  const restart = env.boot();

  const result = await restart.handoff(REQUEST);

  expect(result.reason).toBe('human_wait');
  expect(env.writes).toEqual(['freeze', 'freeze', 'thaw']);
  expect(new Set(env.freeze_ids)).toEqual(new Set([freeze]));
  expect(restart.snapshot().direct_prerequisites[REQUEST.bead_id].frozen).toBe(
    false
  );
});

test('W4 retries an interrupted manual placement under the same freeze after restart', async () => {
  const env = waitingSession();
  env.facts.losePlace = true;
  await env.handoff(REQUEST);
  const freeze =
    env.snapshot().direct_prerequisites[REQUEST.bead_id].handoff_freeze;
  const restarted = env.boot();
  env.facts.losePlace = false;

  const result = await restarted.handoff(REQUEST);

  expect(result.applied).toBe(true);
  expect(freeze).toBeTruthy();
  expect(new Set(env.freeze_ids)).toEqual(new Set([freeze]));
  expect(env.writes.filter((step) => step === 'worktree')).toHaveLength(1);
  expect(env.writes.at(-1)).toBe('cancel');
  expect(restarted.snapshot().direct_prerequisites[REQUEST.bead_id].state).toBe(
    'cancelled'
  );
});

test('W4 thaws a rejected receipt under the original freeze without leaving a handoff', async () => {
  const env = waitingSession();
  env.facts.missingReceipt = true;

  const result = await env.handoff(REQUEST);

  expect(result).toMatchObject({
    applied: false,
    reason: 'handoff_readback_unreviewed'
  });
  expect(env.writes).toEqual(['freeze', 'receipt', 'thaw']);
  expect(new Set(env.freeze_ids).size).toBe(1);
  expect(env.snapshot().direct_prerequisites[REQUEST.bead_id].frozen).toBe(
    false
  );
  expect(env.snapshot().session_handoffs[REQUEST.bead_id]).toBeUndefined();
});

test.each(['placed', 'refused', 'unknown'])(
  'W4 freezes before a manual transfer and reconciles %s placement',
  async (outcome) => {
    const env = waitingSession();
    env.facts.failPlace = outcome === 'refused';
    env.facts.losePlace = outcome === 'unknown';

    const result = await env.handoff(REQUEST);
    const row = env.snapshot().direct_prerequisites[REQUEST.bead_id];

    expect(env.writes[0]).toBe('freeze');
    expect(env.writes.at(-1)).toBe(
      outcome === 'placed' ? 'cancel' : outcome === 'refused' ? 'thaw' : 'place'
    );
    expect(result.applied).toBe(outcome === 'placed');
    expect(row.frozen).toBe(outcome === 'unknown');
    expect(row.state).toBe(outcome === 'placed' ? 'cancelled' : 'waiting');
  }
);

test('persists a direct session before the receipt and links the final seat (UI-qihr)', async () => {
  const env = setup();

  const reply = await env.handoff(REQUEST);

  expect(reply).toMatchObject({ applied: true });
  expect(env.writes).toEqual(['receipt', 'worktree', 'open', 'place']);
  expect(env.bead.metadata.quick_fix_review).toMatch(/^worker@[0-9a-f]{12}$/);
  expect(env.bead.metadata.session_ref).toBe(`claude:${SID}@host`);
  expect(env.boot().snapshot().queue[0].handoff).toBe(REQUEST.bead_id);
});

test.each([
  ['alive', 'ended', 0, 'session_open'],
  ['unverified', 'ended', 0, 'session_unverified'],
  ['dead', 'running', 0, 'session_open'],
  ['dead', 'unknown', 0, 'session_unverified'],
  ['dead', 'ended', 1, 'session_unverified']
])(
  'keeps the queue untouched for registry=%s hub=%s exit=%s (UI-qihr)',
  async (registry, hub, code, reason) => {
    const env = setup();
    Object.assign(env.facts, { registry, state: hub, code });

    const reply = await env.handoff(REQUEST);

    expect(reply.reason).toBe(reason);
    expect(env.snapshot().revision).toBe(0);
    expect(env.writes).toEqual([]);
  }
);

test.each(['failed', 'running', 'queued', 'worker-ineligible', 'human_wait'])(
  'refuses ownership conflict %s before writing (UI-qihr)',
  async (kind) => {
    const env = setup();
    const { root_dir, bead_id } = REQUEST;
    if (kind === 'queued') {
      env.store.place(root_dir, { bead_id, expected_revision: 0 });
    } else if (kind === 'worker-ineligible') {
      env.bead.labels.push(kind);
    } else if (kind === 'human_wait') {
      env.facts.blocked = true;
    } else {
      env.store.appendAttempt(root_dir, {
        expected_revision: 0,
        attempt: {
          bead_id,
          attempt_id: 'old',
          status: kind,
          cause: 'stale_work_unresolved',
          finished_at: 1,
          bead_session_ref: 'claude:previous@host'
        }
      });
    }
    const revision = env.snapshot().revision;

    const reply = await env.handoff(REQUEST);

    expect(reply.applied).toBe(false);
    expect(env.snapshot().revision).toBe(revision);
    expect(env.writes).toEqual([]);
  }
);

test('keeps an incomplete receipt visible before touching the tree (UI-qihr)', async () => {
  const env = setup();
  env.bead.description = '## scope\n- server/';

  const result = await env.handoff(REQUEST);

  expect(result.reason).toMatch(/^handoff_unreviewed:/);
  expect(env.writes).toEqual([]);
  expect(env.boot().snapshot().session_handoffs[REQUEST.bead_id].steps).toEqual(
    []
  );
});

test('projects a retry tile after a placement failure and restart (UI-qihr)', async () => {
  const env = setup();
  env.facts.failPlace = true;
  await env.handoff(REQUEST);

  const rows = pendingSessionRows(env.boot().snapshot(), undefined, vi.fn());

  expect(rows).toMatchObject([
    { bead_id: REQUEST.bead_id, status: 'open', handoff_pending: true }
  ]);
});

test('excludes a handoff during a finish request (UI-qihr)', async () => {
  const env = setup();

  const [, reply] = await Promise.all([
    env.finish(REQUEST),
    env.handoff(REQUEST)
  ]);

  expect(reply.reason).toBe('in_flight');
  expect(env.writes).toEqual([]);
});

test('blocks handoff and finish during the first Bead read of a return click', async () => {
  const env = setup();
  const resume = createSessionContinue({
    ...env.shared,
    snapshot: env.snapshot
  });

  const pending = resume({
    ...REQUEST,
    request_id: 'click',
    session: { provider: 'claude', session_id: SID }
  });
  const [handoff, finish] = await Promise.all([
    env.handoff(REQUEST),
    env.finish(REQUEST)
  ]);
  await pending;

  expect([handoff.reason, finish.reason]).toEqual(['in_flight', 'in_flight']);
  expect(env.writes).toEqual([]);
});

test('preserves an existing spec approval without a quick-fix receipt (UI-qihr)', async () => {
  const env = setup();
  env.bead.metadata.route = 'spec_backed';
  env.bead.metadata.spec_review = 'existing';

  const result = await env.handoff(REQUEST);

  expect(result.applied).toBe(true);
  expect(env.writes).toEqual(['worktree', 'open', 'place']);
  expect(env.bead.metadata.spec_review).toBe('existing');
});

test.each([true, false])(
  'rechecks liveness after restart and resumes only placement when reopened=%s (UI-qihr)',
  async (reopened) => {
    const env = setup();
    env.facts.failPlace = true;
    await env.handoff(REQUEST);
    const after = env.boot();
    env.facts.failPlace = false;
    env.facts.registry = reopened ? 'alive' : 'dead';
    env.writes.length = 0;

    const result = await after.handoff(REQUEST);

    expect(result.applied).toBe(!reopened);
    expect(env.writes).toEqual(reopened ? [] : ['place']);
    if (reopened) {
      expect(result.reason).toBe('session_open');
      expect(
        after.snapshot().session_handoffs[REQUEST.bead_id]
      ).toBeUndefined();
    }
  }
);
