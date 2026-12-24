import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  afterEach,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi
} from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __resetTimingSettingsForTest,
  __setTimingOverridesForTest
} from '../timing-settings.js';
import { agySlotDigest } from './agy-active-account.js';
import {
  createProviderHealth,
  usageResetGraceMs,
  usageUnknownResetMs
} from './provider-health.js';
import { createQueueStore } from './queue-store.js';

const NOW = Date.parse('2026-12-02T00:00:00Z');
const WS = '/repo/one';
const OTHER = '/repo/two';
const HOT = 'failed::team';
const FIRST = 'first::team';
const SECOND = 'second::other';
const PASS = JSON.stringify({ type: 'turn.completed' });
const FAIL = 'incomplete output';
const OUTAGE = JSON.stringify({
  type: 'turn.failed',
  error: { message: 'unexpected status 503 Service Unavailable' }
});

/** @type {string} */
let tmp_state;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-cross-candidate-'));
  vi.stubEnv('XDG_STATE_HOME', tmp_state);
});

afterEach(() => {
  __resetTimingSettingsForTest();
  vi.unstubAllEnvs();
  removeTempDir(tmp_state);
});

const AGY_A = 'a'.repeat(64);
const AGY_B = 'b'.repeat(64);
const AGY_REVIEW_MODEL = 'gemini-4-neon-high';

/** @type {import('../routes/agy-usage.js').RunAgyAuth} */
async function noIsolatedAgy() {
  return {
    code: 0,
    stderr: '',
    stdout: JSON.stringify({ ok: true, isolation: 'shared' })
  };
}

/**
 * No per-account agy run and no registered workspace is the default, so a
 * probe never reads this machine's `agy-auth` or workspace registry.
 *
 * @param {typeof import('./agy-active-account.js').agyActiveAccount.probeReview} probeAgyReview
 * @param {boolean} [codex_review]
 * @param {{ account?: string, runAgyAuth?: import('../routes/agy-usage.js').RunAgyAuth }} [held]
 */
async function agyHealth(
  probeAgyReview,
  codex_review = false,
  { account = AGY_A, runAgyAuth = noIsolatedAgy } = {}
) {
  const store = createQueueStore({ now: () => NOW });
  const health = createProviderHealth({
    store,
    probeAgyReview,
    runAgyAuth,
    registeredWorkspaces: () => [],
    accountCatalog: {},
    now: () => NOW,
    setTimeoutImpl: () => ({ unref() {} }),
    clearTimeoutImpl: () => {}
  });
  for (const attempt_id of ['one', 'two']) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id,
        bead_id: attempt_id,
        runner: codex_review ? 'codex' : 'claude'
      }
    });
    store.holdProviderAttempt(WS, {
      attempt_id,
      runner: 'agy',
      cross_runner: true,
      target: {
        account,
        kind: 'usage_limit',
        model: AGY_REVIEW_MODEL,
        last_error: 'usage_limit',
        detail: 'usage_limit',
        resets_at: NOW,
        attempt_ids: [attempt_id],
        rearm_count: 0
      },
      patch: {
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        cause_detail: {
          agy_review: {
            state: 'held',
            stage: 'implementation_review',
            ...(codex_review ? { codex_review: true } : {}),
            reason: null,
            account_key: account,
            session_id: 'session-' + attempt_id,
            model: AGY_REVIEW_MODEL,
            resets_at: NOW,
            launch_id: attempt_id,
            limit_kind: 'gemini-individual',
            reservation: null,
            input: {
              cwd: '/review',
              packet_file: '/packet',
              packet_sha256: AGY_A,
              base: '1'.repeat(40),
              head: '2'.repeat(40),
              diff_sha256: AGY_B
            }
          }
        }
      }
    });
  }
  await health.start(WS);
  onTestFinished(() => health.stop(WS));
  return { store, health };
}

test('reserves only one agy parent on a passing alternate probe and keeps the source hold', async () => {
  const env = await agyHealth(async (_, { busy }) =>
    busy() ? { state: 'waiting' } : { state: 'ready', account: AGY_B }
  );

  env.health.probeNow('agy');
  await new Promise(setImmediate);
  env.health.probeNow('agy');
  await new Promise(setImmediate);

  const q = env.store.snapshot(WS);
  expect(q.provider_hold.agy.targets[0]).toMatchObject({
    account: AGY_A,
    attempt_ids: ['two']
  });
  expect(q.attempts.one.cause_detail?.agy_review).toMatchObject({
    state: 'reserved',
    reservation: { account: AGY_B }
  });
});

test('keeps a Codex review held until the same-model probe finds an allowed account', async () => {
  const slot = {
    name: 'standby',
    account: 'standby@example.test',
    saved_at: '2026-12-01T00:00:00Z',
    usage: null,
    usage_at: null,
    active: false
  };
  const account = agySlotDigest(slot);
  if (!account) {
    throw new Error('test slot must have an account key');
  }
  let available = false;
  const env = await agyHealth(
    async (target, { alternate, eligible }) =>
      available &&
      alternate &&
      eligible?.(slot) &&
      target.model === AGY_REVIEW_MODEL
        ? { state: 'ready', account }
        : { state: 'waiting' },
    true
  );
  env.store.setProviderLimitPolicy(WS, {
    expected_revision: env.store.snapshot(WS).revision,
    runner: 'agy',
    patch: { mode: 'switch', accounts: [slot.account] }
  });

  env.health.probeNow('agy');
  await new Promise(setImmediate);
  const unavailable = env.store.snapshot(WS);
  available = true;
  env.health.probeNow('agy');
  await new Promise(setImmediate);
  const ready = env.store.snapshot(WS);

  expect(unavailable.provider_hold.agy.targets[0].attempt_ids).toEqual([
    'one',
    'two'
  ]);
  expect(ready.attempts.one.cause_detail?.agy_review).toMatchObject({
    codex_review: true,
    model: AGY_REVIEW_MODEL,
    state: 'reserved',
    reservation: { account }
  });
  expect(ready.auto_resume_pending).toEqual([]);
});

test.each(/** @type {const} */ (['absent', 'waiting', 'ambiguous']))(
  'distinguishes an agy roster judgment of %s',
  async (state) => {
    const env = await agyHealth(async () => ({ state }));

    env.health.probeNow('agy');
    await new Promise(setImmediate);

    const q = env.store.snapshot(WS);
    expect(env.store.providerHolds.holds().agy?.targets?.length ?? 0).toBe(
      state === 'absent' ? 0 : 1
    );
    expect(q.attempts.one.cause_detail?.agy_review?.state).toBe(
      state === 'waiting' ? 'held' : 'unconfirmed'
    );
  }
);

test('leaves attached reviews to the machine login even when their account answers with room', async () => {
  const slot = {
    name: 'held',
    account: 'held@example.test',
    active: false,
    isolated: true,
    saved_at: '2026-12-01T00:00:00Z',
    usage: [{ group: 'Gemini Models', window: '5h', remaining_fraction: 0.75 }],
    usage_at: '2026-12-01T23:00:00Z'
  };
  /** @type {Record<string, unknown>} */
  const answers = {
    state: { ok: true, isolation: 'per_account' },
    list: { ok: true, active: null, slots: [slot], capabilities: {} },
    models: { ok: true, models: [AGY_REVIEW_MODEL] },
    usage: { ok: true, slot }
  };
  const env = await agyHealth(async () => ({ state: 'waiting' }), false, {
    account: String(agySlotDigest(slot)),
    runAgyAuth: async ([command]) => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify(answers[command])
    })
  });

  env.health.probeNow('agy');
  await new Promise(setImmediate);

  expect(env.store.snapshot(WS).provider_hold.agy.targets).toMatchObject([
    { attempt_ids: ['one', 'two'] }
  ]);
});

/** @param {number|null} [resets_at] */
function usageLimit(resets_at = null) {
  return JSON.stringify({
    type: 'turn.failed',
    error: {
      message: JSON.stringify({
        type: 'error',
        status: 429,
        error: {
          type: 'usage_limit_reached',
          message: 'Account usage limit reached',
          resets_at
        }
      })
    }
  });
}

/**
 * @param {string} key
 * @param {number} [pct]
 */
function row(key, pct = 1) {
  return {
    key,
    email: `${key}@example.test`,
    status: 'ok',
    windows: [{ pct, resetsAt: null }],
    credits: { has_credits: true, unlimited: false, balance: 20 }
  };
}

/**
 * @param {(key: string) => string|Promise<string>} response
 * @param {ReturnType<typeof row>[]} [rows]
 */
function setup(response, rows = [row(FIRST), row(SECOND)]) {
  let clock = NOW;
  const now = () => clock;
  const store = createQueueStore({ now });
  const listCodexFresh = vi.fn(async () => ({
    ok: /** @type {const} */ (true),
    accounts: rows,
    active_key: HOT
  }));
  /** @type {string[]} */
  const probe_accounts = [];
  /** @type {Map<{ fn: () => void }, number>} */
  const timers = new Map();
  const notify = { providerRecovered: vi.fn() };
  const timeline = { append: vi.fn() };
  const onPending = vi.fn(async () => ({}));
  const codexCredit = {
    settingsOf: vi.fn(
      /** @type {import('./codex-switch-candidate.js').CreditLedger['settingsOf']} */ (
        () => ({ allow_credits: true, daily_cap: 20 })
      )
    ),
    consumedToday: vi.fn(() => 0)
  };
  const health = createProviderHealth({
    store,
    now,
    notify,
    timeline,
    onPending,
    codexCredit,
    listCodexFresh,
    accountCatalog: {
      listCodex: async () => ({ ok: true, accounts: [row(HOT)] })
    },
    setTimeoutImpl(fn, delay) {
      const timer = { fn };
      timers.set(timer, now() + delay);
      return timer;
    },
    clearTimeoutImpl(timer) {
      timers.delete(timer);
    },
    stateDir: () => tmp_state,
    codexAccountHomeDir: (key) => key,
    prepareCodexAccountHome: async ({ home_dir }) => ({
      ok: true,
      home_dir
    }),
    catalog: {
      model_index: { sol: 'codex' },
      runners: {
        codex: { command: 'codex', efforts: [], models: { sol: { id: 'sol' } } }
      }
    },
    spawnImpl(_command, _args, options) {
      const key = /** @type {string} */ (options.env.CODEX_HOME);
      probe_accounts.push(key);
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn()
      });
      void Promise.resolve(response(key)).then((output) => {
        child.stdout.end(output + '\n');
        child.stderr.end();
        child.emit('close', output === PASS ? 0 : 1);
      });
      return child;
    }
  });
  return {
    store,
    health,
    listCodexFresh,
    codexCredit,
    notify,
    timeline,
    onPending,
    probe_accounts,
    target: () => store.providerHolds.holds().codex?.targets[0],
    /** @param {number} ms */
    advance(ms) {
      clock += ms;
    },
    fireNext() {
      const [entry] = [...timers].sort(([, left], [, right]) => left - right);
      const [timer, at] = entry;
      timers.delete(timer);
      clock = Math.max(clock, at);
      timer.fn();
      return at;
    }
  };
}

/**
 * @param {ReturnType<typeof setup>} env
 * @param {string} workspace
 * @param {string[]} accounts
 * @param {'wait'|'switch'} [mode]
 */
function setPolicy(env, workspace, accounts, mode = 'switch') {
  env.store.setProviderLimitPolicy(workspace, {
    expected_revision: env.store.snapshot(workspace).revision,
    runner: 'codex',
    patch: { mode, accounts }
  });
}

/**
 * @param {ReturnType<typeof setup>} env
 * @param {string} workspace
 * @param {string} id
 * @param {{ cross?: boolean, account?: string, limit_kind?: string, resets_at?: number|null }} [options]
 */
function hold(env, workspace, id, options = {}) {
  const {
    cross = true,
    account = HOT,
    limit_kind = 'account',
    resets_at = null
  } = options;
  env.store.appendAttempt(workspace, {
    expected_revision: env.store.snapshot(workspace).revision,
    attempt: { attempt_id: id, bead_id: id }
  });
  env.store.holdProviderAttempt(workspace, {
    attempt_id: id,
    runner: 'codex',
    patch: {
      runner: cross ? 'claude' : 'codex',
      status: 'paused',
      cause: 'provider_outage:usage_limit'
    },
    target: {
      kind: 'usage_limit',
      model: 'sol',
      account,
      detail: 'usage_limit',
      last_error: 'initial',
      resets_at,
      rearm_count: 0,
      attempt_ids: [],
      limit_kind
    },
    ...(cross ? { cross_runner: true } : {})
  });
}

/** Flush the fake child and the probe turn's async continuations. */
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

/** Defer a fake probe response until the test changes the state. */
function pendingResponse() {
  /** @type {(output: string) => void} */
  let respond = () => {};
  /** @type {Promise<string>} */
  const promise = new Promise((resolve) => {
    respond = resolve;
  });
  return { promise, respond };
}

/** @param {ReturnType<typeof setup>} env */
async function probeNow(env) {
  env.health.probeNow('codex');
  await flush();
}

test('releases only switch-policy cross members on a passing candidate', async () => {
  const env = setup((key) => (key === HOT ? usageLimit() : PASS));
  setPolicy(env, WS, [FIRST]);
  setPolicy(env, OTHER, [FIRST], 'wait');
  hold(env, WS, 'cross');
  hold(env, WS, 'own', { cross: false });
  hold(env, OTHER, 'waiting');
  await env.health.start(WS);
  await env.health.start(OTHER);

  await probeNow(env);

  expect(env.probe_accounts).toEqual([HOT, FIRST]);
  expect(env.store.snapshot(WS).provider_hold_members).toHaveProperty('own');
  expect(env.store.snapshot(OTHER).provider_hold_members).toHaveProperty(
    'waiting'
  );
  expect(env.store.snapshot(WS).auto_resume_pending).toEqual([
    expect.objectContaining({
      attempt_id: 'cross',
      account: null,
      kind: 'provider_outage'
    })
  ]);
  expect(env.target()).toMatchObject({ account: HOT, rearm_count: 1 });
  expect(env.timeline.append).toHaveBeenCalledWith(
    expect.objectContaining({
      attempt_id: 'cross',
      summary: 'codex 보류 해제 · 전환 후보 프로브 통과'
    })
  );
});

test.each([
  ['passes', PASS],
  ['fails without a rejection', FAIL],
  ['reports a provider-wide outage', OUTAGE]
])(
  'skips candidate selection when the held-account probe %s',
  async (_label, output) => {
    const env = setup(() => output);
    setPolicy(env, WS, [FIRST]);
    hold(env, WS, 'cross');
    await env.health.start(WS);

    await probeNow(env);

    expect(env.probe_accounts).toEqual([HOT]);
    expect(env.listCodexFresh).not.toHaveBeenCalled();
    expect(Boolean(env.target())).toBe(output !== PASS);
  }
);

test.each([
  'empty allow-list',
  'no resumable member',
  'wait policy',
  'no candidate'
])('skips candidate probing with %s', async (reason) => {
  const env = setup(
    () => usageLimit(),
    reason === 'no candidate' ? [] : undefined
  );
  setPolicy(
    env,
    WS,
    reason === 'empty allow-list' ? [] : [FIRST],
    reason === 'wait policy' ? 'wait' : 'switch'
  );
  hold(env, WS, 'cross');
  if (reason === 'no resumable member') {
    env.store.updateAttempt(WS, {
      attempt_id: 'cross',
      patch: { dismissed_at: NOW }
    });
  }
  await env.health.start(WS);

  await probeNow(env);

  expect(env.probe_accounts).toEqual([HOT]);
  expect(env.store.snapshot(WS).provider_hold_members).toHaveProperty('cross');
});

test.each([
  ['usage limit', usageLimit(), [HOT, FIRST, SECOND]],
  ['general failure', FAIL, [HOT, FIRST]]
])(
  'applies the fallback rule after the first candidate returns %s',
  async (_label, first_result, expected) => {
    const env = setup((key) =>
      key === HOT ? usageLimit() : key === FIRST ? first_result : PASS
    );
    setPolicy(env, WS, [FIRST, SECOND]);
    hold(env, WS, 'cross');
    await env.health.start(WS);

    await probeNow(env);

    expect(env.probe_accounts).toEqual(expected);
    expect(env.store.providerHolds.holds().codex.targets).toHaveLength(1);
  }
);

test.each([FIRST, SECOND])(
  'shares probe results across repos when the second repo allows %s',
  async (other_candidate) => {
    const env = setup((key) => (key === HOT ? usageLimit() : PASS));
    setPolicy(env, WS, [FIRST]);
    setPolicy(env, OTHER, [other_candidate]);
    hold(env, WS, 'one');
    hold(env, OTHER, 'two');
    await env.health.start(WS);
    await env.health.start(OTHER);

    await probeNow(env);

    expect(env.probe_accounts).toEqual([
      HOT,
      ...new Set([FIRST, other_candidate])
    ]);
    expect(env.store.snapshot(WS).provider_hold_members).toEqual({});
    expect(env.store.snapshot(OTHER).provider_hold_members).toEqual({});
    expect(env.notify.providerRecovered).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        candidate_accounts: [...new Set([FIRST, other_candidate])].map(
          (key) => row(key).email
        )
      })
    );
  }
);

test('applies workspace credit exclusion per member and the global credit ledger', async () => {
  const env = setup(
    (key) => (key === HOT ? usageLimit() : PASS),
    [row(FIRST, 100), row(SECOND, 100)]
  );
  env.codexCredit.settingsOf.mockImplementation(
    (/** @type {string} */ key) => ({
      allow_credits: key === FIRST,
      daily_cap: 20
    })
  );
  setPolicy(env, WS, [SECOND, FIRST]);
  hold(env, WS, 'shared-credit', { limit_kind: 'workspace_credits' });
  hold(env, WS, 'account-window');
  await env.health.start(WS);

  await probeNow(env);

  expect(env.probe_accounts).toEqual([HOT, FIRST]);
  expect(Object.keys(env.store.snapshot(WS).provider_hold_members)).toEqual([
    'shared-credit'
  ]);
});

test('skips a held account and a credit account at its daily cap', async () => {
  const env = setup(
    (key) => (key === HOT ? usageLimit() : PASS),
    [row(FIRST), row(SECOND, 100)]
  );
  env.codexCredit.consumedToday.mockReturnValue(20);
  setPolicy(env, WS, [FIRST, SECOND]);
  hold(env, WS, 'cross');
  hold(env, OTHER, 'held', { account: FIRST });
  await env.health.start(WS);

  env.fireNext();
  await flush();

  expect(env.probe_accounts).toEqual([HOT]);
  expect(env.store.snapshot(WS).provider_hold_members).toHaveProperty('cross');
});

test.each([
  'policy',
  'allow-list',
  'held account',
  'target',
  'member',
  'detached'
])('revalidates the %s after an in-flight candidate passes', async (change) => {
  const candidate = pendingResponse();
  const env = setup((key) => (key === HOT ? usageLimit() : candidate.promise));
  setPolicy(env, WS, [FIRST]);
  hold(env, WS, 'cross');
  await env.health.start(WS);
  await probeNow(env);
  expect(env.probe_accounts).toEqual([HOT, FIRST]);

  if (change === 'policy') {
    setPolicy(env, WS, [FIRST], 'wait');
  } else if (change === 'allow-list') {
    setPolicy(env, WS, [SECOND]);
  } else if (change === 'held account') {
    hold(env, OTHER, 'held', { account: FIRST });
  } else if (change === 'target') {
    env.store.providerHolds.update(env.target().target_id, {
      last_error: 'new evidence'
    });
  } else if (change === 'member') {
    env.store.updateAttempt(WS, {
      attempt_id: 'cross',
      patch: { dismissed_at: NOW }
    });
  } else {
    env.health.stop(WS);
    await env.health.start(WS);
  }
  candidate.respond(PASS);
  await flush();

  expect(env.store.snapshot(WS).provider_hold_members).toHaveProperty('cross');
  expect(env.notify.providerRecovered).not.toHaveBeenCalled();
});

test('caps the next turn after rejection and sees a candidate that becomes available', async () => {
  const reset = NOW + 7_200_000;
  const rows = [row(FIRST, 100), row(SECOND)];
  const pending = pendingResponse();
  const env = setup(
    (key) =>
      key === HOT ? usageLimit(reset) : key === SECOND ? pending.promise : PASS,
    rows
  );
  env.codexCredit.settingsOf.mockReturnValue({
    allow_credits: false,
    daily_cap: 20
  });
  setPolicy(env, WS, [FIRST, SECOND]);
  hold(env, WS, 'cross');
  await env.health.start(WS);
  await probeNow(env);
  const deadline = NOW + usageUnknownResetMs();
  const after_rejection = env.target();

  env.advance(10_000);
  expect(env.health.probeNow('codex')).toEqual({ armed: 0, eligible: 1 });
  pending.respond(usageLimit(reset + 100_000));
  await flush();
  expect(env.target()).toEqual(after_rejection);
  rows[0] = row(FIRST);
  const next_at = env.fireNext();
  await flush();

  expect(after_rejection).toMatchObject({
    resets_at: reset,
    next_probe_at: deadline
  });
  expect(next_at).toBe(deadline);
  expect(env.probe_accounts).toEqual([HOT, SECOND, HOT, FIRST]);
  expect(env.listCodexFresh).toHaveBeenCalledTimes(2);
  expect(env.store.snapshot(WS).provider_hold_members).toEqual({});
});

test('honors the reported reset deadline when no eligible repo is attached', async () => {
  const reset = NOW + 7_200_000;
  const env = setup(() => usageLimit(reset));
  setPolicy(env, WS, [FIRST], 'wait');
  hold(env, WS, 'cross');
  await env.health.start(WS);

  await probeNow(env);

  expect(env.target().next_probe_at).toBe(reset + usageResetGraceMs());
});

test.each([
  ['switch', NOW + usageUnknownResetMs()],
  ['wait', NOW + 7_200_000 + usageResetGraceMs()]
])(
  'arms the first probe of a far-reset hold by the %s policy',
  async (mode, expected) => {
    const env = setup(() => usageLimit());
    setPolicy(env, WS, [FIRST], /** @type {'switch'|'wait'} */ (mode));
    hold(env, WS, 'cross', { resets_at: NOW + 7_200_000 });

    await env.health.start(WS);

    expect(env.target().next_probe_at).toBe(expected);
  }
);

test.each(['late attach', 'new cross member', 'policy change'])(
  'advances an existing far-reset probe after a %s',
  async (change) => {
    const reset = NOW + 7_200_000;
    const env = setup((key) => (key === HOT ? usageLimit(reset) : PASS));
    const switching_workspace = change === 'policy change' ? WS : OTHER;
    setPolicy(
      env,
      switching_workspace,
      [FIRST],
      change === 'policy change' ? 'wait' : 'switch'
    );
    hold(env, WS, 'initial', { cross: false, resets_at: reset });
    if (change !== 'new cross member') {
      hold(env, switching_workspace, 'cross', { resets_at: reset });
    }
    await env.health.start(WS);
    const original_deadline = env.target().next_probe_at;
    const elapsed = 30_000;
    env.advance(elapsed);

    if (change === 'late attach') {
      await env.health.start(OTHER);
    } else if (change === 'new cross member') {
      hold(env, OTHER, 'cross', { resets_at: reset });
      env.health.sync(OTHER);
    } else {
      setPolicy(env, WS, [FIRST]);
      env.health.sync(WS);
    }
    const shortened_deadline = env.target().next_probe_at;
    const fired_at = env.fireNext();
    await flush();

    expect(original_deadline).toBe(reset + usageResetGraceMs());
    expect(shortened_deadline).toBe(NOW + elapsed + usageUnknownResetMs());
    expect(fired_at).toBe(shortened_deadline);
    expect(env.probe_accounts).toEqual([HOT, FIRST]);
  }
);

test('keeps a capped timer at its deadline during repeated sync', async () => {
  const reset = NOW + 7_200_000;
  const env = setup(() => usageLimit(reset));
  hold(env, WS, 'initial', { cross: false, resets_at: reset });
  await env.health.start(WS);
  setPolicy(env, OTHER, [FIRST]);
  hold(env, OTHER, 'cross', { resets_at: reset });
  env.health.sync(OTHER);
  const deadline = env.target().next_probe_at;
  env.advance(30_000);
  const read_candidates = vi.spyOn(env.store, 'crossCandidateInputs');

  env.health.sync(WS);
  env.health.sync(OTHER);

  expect(deadline).toBe(NOW + usageUnknownResetMs());
  expect(env.target().next_probe_at).toBe(deadline);
  expect(read_candidates).not.toHaveBeenCalled();
});

test.each([
  ['explicit', usageLimit(NOW + 7_200_000)],
  ['failure backoff', FAIL]
])(
  'preserves a queued %s deadline when the cap shrinks',
  async (_label, output) => {
    const env = setup(() => output, []);
    setPolicy(env, WS, [FIRST]);
    hold(env, WS, 'cross');
    await env.health.start(WS);
    await probeNow(env);
    const deadline = env.target().next_probe_at;
    __setTimingOverridesForTest({ provider_usage_unknown_reset_seconds: 60 });
    const read_candidates = vi.spyOn(env.store, 'crossCandidateInputs');

    env.health.sync(WS);

    expect(deadline).toBeGreaterThan(NOW + usageUnknownResetMs());
    expect(env.target().next_probe_at).toBe(deadline);
    expect(read_candidates).not.toHaveBeenCalled();
  }
);

test('retries a failed partial-release save on the next probe turn', async () => {
  const env = setup((key) => (key === HOT ? usageLimit() : PASS));
  setPolicy(env, WS, [FIRST]);
  hold(env, WS, 'cross');
  await env.health.start(WS);
  vi.spyOn(env.store, 'settleProviderMembers').mockImplementationOnce(() => {
    throw new Error('queue save failed');
  });

  await probeNow(env);
  const after_failure = env.store.snapshot(WS);
  env.fireNext();
  await flush();

  expect(after_failure.provider_hold_members).toHaveProperty('cross');
  expect(after_failure.auto_resume_pending).toEqual([]);
  expect(env.store.snapshot(WS).provider_hold_members).toEqual({});
  expect(env.notify.providerRecovered).toHaveBeenCalledTimes(1);
});
