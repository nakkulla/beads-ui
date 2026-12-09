import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MESSAGE_TYPES } from '../../app/protocol.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest
} from '../worker/attach.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { setConnWorkspace } from './context.js';
import { createKeyedFrameNormalizer } from './keyed-frames-fixture.js';
import {
  __refreshWorkerAccountCatalogForTest,
  __refreshWorkspaceAccountDefaultsForTest,
  __resetWorkerQueueForTest,
  __setWorkerAccountCatalogForTest,
  __setWorkspaceAccountsReaderForTest,
  decorateQueue,
  handleSubscribeWorkerQueue,
  handleWorkerAttemptResume,
  handleWorkerProviderLimitPolicySet,
  handleWorkerProviderProbeNow
} from './worker-handlers.js';

const WS = '/tmp/provider-outage-handler-workspace';

/** @type {string} */
let tmp_state;

/**
 * Build one WebSocket-shaped recorder.
 */
function fakeSocket() {
  return /** @type {any} */ ({ send: vi.fn() });
}

/**
 * Parse every envelope sent to a fake socket, folding keyed patch frames back
 * into their snapshot form. A fresh normalizer per call keeps this a pure
 * replay of the recorded calls, so repeated reads never double-apply a patch.
 *
 * @param {any} socket
 */
function sent(socket) {
  const normalize = createKeyedFrameNormalizer();
  return socket.send.mock.calls.map((/** @type {any[]} */ call) =>
    JSON.parse(normalize(String(call[0])))
  );
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-provider-ws-'));
  process.env.XDG_STATE_HOME = tmp_state;
  __resetWorkerQueueForTest();
  __resetWorkerAttachmentsForTest();
});

afterEach(() => {
  __resetWorkerQueueForTest();
  __resetWorkerAttachmentsForTest();
  delete process.env.XDG_STATE_HOME;
  removeTempDir(tmp_state);
});

describe('worker provider limit policy handler', () => {
  // RED 17 (spec §5)
  test('declares the policy message in the shared protocol', () => {
    expect(MESSAGE_TYPES).toContain('worker-provider-limit-policy-set');
    expect(MESSAGE_TYPES).not.toContain('worker-provider-auto-switch-toggle');
  });

  // RED 18 (spec §5)
  test('refuses a runner, mode or threshold outside the contract', () => {
    const caller = fakeSocket();
    setConnWorkspace(caller, { root_dir: WS, db_path: '/tmp/db' });
    /**
     * @param {any} payload
     */
    const call = (payload) => {
      handleWorkerProviderLimitPolicySet(
        caller,
        /** @type {any} */ ({
          id: 'policy-bad',
          type: 'worker-provider-limit-policy-set',
          payload
        })
      );
    };

    call({ runner: 'gemini', patch: {}, expected_revision: 0 });
    call({ runner: 'claude', patch: { mode: 'pause' }, expected_revision: 0 });
    call({
      runner: 'claude',
      patch: { preempt_pct: 0 },
      expected_revision: 0
    });

    expect(
      sent(caller).map((/** @type {any} */ envelope) => envelope.error?.code)
    ).toEqual(['bad_request', 'bad_request', 'bad_request']);
  });

  // RED 19 (spec §5)
  test('writes with CAS and fans the policy out in a queue snapshot', () => {
    const subscriber = fakeSocket();
    const caller = fakeSocket();
    setConnWorkspace(subscriber, { root_dir: WS, db_path: '/tmp/db' });
    setConnWorkspace(caller, { root_dir: WS, db_path: '/tmp/db' });
    handleSubscribeWorkerQueue(
      subscriber,
      /** @type {any} */ ({
        id: 'subscribe-1',
        type: 'subscribe-worker-queue',
        payload: { id: 'client-1' }
      })
    );
    subscriber.send.mockClear();
    const revision = getWorkerRuntime().queueStore.snapshot(WS).revision;

    handleWorkerProviderLimitPolicySet(
      caller,
      /** @type {any} */ ({
        id: 'policy-1',
        type: 'worker-provider-limit-policy-set',
        payload: {
          runner: 'claude',
          patch: { mode: 'wait', accounts: ['a@example.com'], preempt_pct: 80 },
          expected_revision: revision
        }
      })
    );

    const expected_policy = {
      mode: 'wait',
      accounts: ['a@example.com'],
      preempt_5h_pct: 80,
      preempt_weekly_pct: 80,
      candidate_order: 'listed'
    };
    expect(sent(caller)[0].payload).toMatchObject({
      applied: true,
      conflict: false,
      queue: {
        revision: revision + 1,
        provider_limit_policy: { claude: expected_policy }
      }
    });
    expect(sent(subscriber)).toContainEqual(
      expect.objectContaining({
        type: 'worker-queue-snapshot',
        payload: expect.objectContaining({
          queue: expect.objectContaining({
            provider_limit_policy: expect.objectContaining({
              claude: expected_policy
            })
          })
        })
      })
    );
  });

  test('reevaluates held switches once after a policy write', async () => {
    const caller = fakeSocket();
    setConnWorkspace(caller, { root_dir: WS, db_path: '/tmp/db' });
    const reevaluateProviderSwitches = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { reevaluateProviderSwitches } })
    );
    const revision = getWorkerRuntime().queueStore.snapshot(WS).revision;

    handleWorkerProviderLimitPolicySet(
      caller,
      /** @type {any} */ ({
        id: 'policy-reevaluate',
        type: 'worker-provider-limit-policy-set',
        payload: {
          runner: 'claude',
          patch: { mode: 'switch' },
          expected_revision: revision
        }
      })
    );
    await vi.waitFor(() => {
      expect(reevaluateProviderSwitches).toHaveBeenCalled();
    });

    expect(reevaluateProviderSwitches.mock.calls).toEqual([[WS]]);
  });
});

describe('worker provider queue projection', () => {
  test('projects the delayed prior window evidence into the public queue', () => {
    const window = {
      cause: 'identity_missing',
      pane_id: 'wX:pC1',
      window_name: '이전 실행',
      missing: ['released.json.pane_group']
    };
    const raw = {
      ...getWorkerRuntime().queueStore.snapshot(WS),
      admission: {
        'UI-wait': { reason: 'prior_window_active', at: 1000, window }
      }
    };

    const projected = decorateQueue(WS, raw);

    expect(projected.admission).toEqual({
      'UI-wait': { reason: 'prior_window_active', at: 1000, window }
    });
  });

  test.each([
    ['prior_window_active', [{ cause: 'query_failed' }]],
    ['receipt_unreachable', { cause: 'query_failed' }]
  ])(
    'omits unrelated or malformed window evidence for %s',
    (reason, window) => {
      const raw = {
        ...getWorkerRuntime().queueStore.snapshot(WS),
        admission: { 'UI-wait': { reason, at: 1000, window } }
      };

      const projected = decorateQueue(WS, raw);

      expect(projected.admission).toEqual({ 'UI-wait': { reason, at: 1000 } });
    }
  );

  test('projects provider-gate admissions without changing other records', () => {
    const raw = {
      ...getWorkerRuntime().queueStore.snapshot(WS),
      admission: {
        'UI-gate': {
          reason: 'provider_gate',
          at: 1000,
          gate: {
            runner: 'codex',
            kind: 'usage_limit',
            account: 'codex-key',
            unresolved: false
          }
        },
        'UI-other': { reason: 'receipt_unreachable', at: 2000 }
      }
    };

    const projected = decorateQueue(WS, raw);

    expect(/** @type {any} */ (projected).admission).toEqual({
      'UI-gate': {
        reason: 'provider_gate',
        at: 1000,
        gate: {
          runner: 'codex',
          kind: 'usage_limit',
          account: 'codex-key',
          unresolved: false
        }
      },
      'UI-other': { reason: 'receipt_unreachable', at: 2000 }
    });
  });

  test('refreshes Claude accounts after a queue subscription', async () => {
    const socket = fakeSocket();
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __setWorkerAccountCatalogForTest({
      listClaude: vi.fn(async () => ({
        ok: true,
        accounts: [
          {
            email: 'one@example.com',
            alias: '업무',
            status: 'ok',
            windows: [{ key: '5h', pct: 20, resetsAt: null }]
          }
        ]
      }))
    });

    handleSubscribeWorkerQueue(
      socket,
      /** @type {any} */ ({
        id: 'subscribe-accounts',
        type: 'subscribe-worker-queue',
        payload: { id: 'client-accounts' }
      })
    );
    await vi.waitFor(() => {
      expect(
        sent(socket).some(
          (/** @type {any} */ message) =>
            message.type === 'worker-queue-snapshot' &&
            message.payload?.queue?.account_catalog?.claude?.[0]?.email ===
              'one@example.com'
        )
      ).toBe(true);
    });
  });

  test('marks the logged-in account row active from the catalog key', async () => {
    const socket = fakeSocket();
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __setWorkerAccountCatalogForTest({
      listClaude: vi.fn(async () => ({
        ok: true,
        active_key: 'k-two',
        accounts: [
          { key: 'k-one', email: 'one@example.com', status: 'ok', windows: [] },
          { key: 'k-two', email: 'two@example.com', status: 'ok', windows: [] }
        ]
      }))
    });

    handleSubscribeWorkerQueue(
      socket,
      /** @type {any} */ ({
        id: 'subscribe-active-account',
        type: 'subscribe-worker-queue',
        payload: { id: 'client-active-account' }
      })
    );

    await vi.waitFor(() => {
      const rows = sent(socket)
        .filter(
          (/** @type {any} */ message) =>
            message.type === 'worker-queue-snapshot' &&
            Array.isArray(message.payload?.queue?.account_catalog?.claude)
        )
        .map(
          (/** @type {any} */ message) =>
            message.payload.queue.account_catalog.claude
        )
        .at(-1);
      expect(
        rows?.map((/** @type {any} */ row) => [row.email, row.active])
      ).toEqual([
        ['one@example.com', false],
        ['two@example.com', true]
      ]);
    });
  });

  test('projects Codex accounts by their durable key', async () => {
    const socket = fakeSocket();
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __setWorkerAccountCatalogForTest({
      listClaude: vi.fn(async () => ({ ok: false, reason: 'unavailable' })),
      listCodex: vi.fn(async () => ({
        ok: true,
        accounts: [
          {
            key: 'acct-1',
            email: 'one@example.com',
            alias: '업무',
            status: 'ok',
            windows: []
          }
        ]
      }))
    });

    handleSubscribeWorkerQueue(
      socket,
      /** @type {any} */ ({
        id: 'subscribe-codex-accounts',
        type: 'subscribe-worker-queue',
        payload: { id: 'client-codex-accounts' }
      })
    );

    await vi.waitFor(() => {
      expect(
        sent(socket).some(
          (/** @type {any} */ message) =>
            message.type === 'worker-queue-snapshot' &&
            message.payload?.queue?.account_catalog?.codex?.[0]?.key ===
              'acct-1'
        )
      ).toBe(true);
    });
  });

  test('carries both repo default accounts on the snapshot', async () => {
    __setWorkspaceAccountsReaderForTest(async () => ({
      ok: true,
      value: {
        schema: 1,
        claude_account: 'repo@example.com',
        codex_account: 'repo-codex-key'
      }
    }));

    await __refreshWorkspaceAccountDefaultsForTest(WS);
    const projected = decorateQueue(
      WS,
      getWorkerRuntime().queueStore.snapshot(WS)
    );

    expect(/** @type {any} */ (projected).workspace_account_defaults).toEqual({
      claude_account: 'repo@example.com',
      codex_account: 'repo-codex-key'
    });
  });

  test('fills the repo default accounts from the projection itself', async () => {
    __setWorkspaceAccountsReaderForTest(async () => ({
      ok: true,
      value: { schema: 1, claude_account: 'repo@example.com' }
    }));

    decorateQueue(WS, getWorkerRuntime().queueStore.snapshot(WS));

    await vi.waitFor(() => {
      expect(
        /** @type {any} */ (
          decorateQueue(WS, getWorkerRuntime().queueStore.snapshot(WS))
        ).workspace_account_defaults
      ).toEqual({ claude_account: 'repo@example.com' });
    });
  });

  test('re-reads the repo defaults after the re-read interval', async () => {
    let account = 'first@example.com';
    __setWorkspaceAccountsReaderForTest(async () => ({
      ok: true,
      value: { schema: 1, claude_account: account }
    }));
    await __refreshWorkspaceAccountDefaultsForTest(WS);
    account = 'second@example.com';

    await __refreshWorkspaceAccountDefaultsForTest(WS);
    const within_interval = /** @type {any} */ (
      decorateQueue(WS, getWorkerRuntime().queueStore.snapshot(WS))
    ).workspace_account_defaults;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await __refreshWorkspaceAccountDefaultsForTest(WS);
    const after_interval = /** @type {any} */ (
      decorateQueue(WS, getWorkerRuntime().queueStore.snapshot(WS))
    ).workspace_account_defaults;
    clock.mockRestore();

    expect([within_interval, after_interval]).toEqual([
      { claude_account: 'first@example.com' },
      { claude_account: 'second@example.com' }
    ]);
  });

  test('omits the repo default accounts when the layer is unreadable', async () => {
    __setWorkspaceAccountsReaderForTest(async () => ({
      ok: false,
      error: 'bd kv get failed'
    }));

    await __refreshWorkspaceAccountDefaultsForTest(WS);
    const projected = decorateQueue(
      WS,
      getWorkerRuntime().queueStore.snapshot(WS)
    );

    expect(projected).not.toHaveProperty('workspace_account_defaults');
  });

  test('adds the first outage probe time without changing durable state', () => {
    const since = Date.now();
    const raw = {
      ...getWorkerRuntime().queueStore.snapshot(WS),
      provider_hold: {
        claude: {
          since,
          generation: 1,
          targets: [
            {
              kind: 'outage',
              model: 'opus',
              account: null,
              detail: 'overloaded_529',
              last_error: 'API Error: 529',
              resets_at: null,
              rearm_count: 0,
              attempt_ids: ['attempt-1']
            }
          ]
        }
      }
    };

    const projected = decorateQueue(WS, raw);

    expect(
      /** @type {any} */ (projected).provider_hold.claude.targets[0]
        .next_probe_at
    ).toBe(since + 60_000);
    expect(raw.provider_hold.claude.targets[0]).not.toHaveProperty(
      'next_probe_at'
    );
  });

  test('omits an expired first-probe estimate', () => {
    const raw = {
      ...getWorkerRuntime().queueStore.snapshot(WS),
      provider_hold: {
        claude: {
          since: Date.now() - 120_000,
          generation: 1,
          targets: [
            {
              kind: 'outage',
              model: 'opus',
              account: null,
              detail: 'overloaded_529',
              last_error: 'API Error: 529',
              resets_at: null,
              rearm_count: 0,
              attempt_ids: ['attempt-1']
            }
          ]
        }
      }
    };

    const projected = decorateQueue(WS, raw);

    expect(
      /** @type {any} */ (projected).provider_hold.claude.targets[0]
    ).not.toHaveProperty('next_probe_at');
  });

  test('adds the reset grace to a future usage-limit probe', () => {
    const resets_at = Date.now() + 120_000;
    const raw = {
      ...getWorkerRuntime().queueStore.snapshot(WS),
      provider_hold: {
        claude: {
          since: Date.now(),
          generation: 1,
          targets: [
            {
              kind: 'usage_limit',
              model: 'opus',
              account: 'one@example.com',
              detail: 'usage_limit',
              last_error: 'usage limit',
              resets_at,
              rearm_count: 0,
              attempt_ids: ['attempt-1']
            }
          ]
        }
      }
    };

    const projected = decorateQueue(WS, raw);

    expect(
      /** @type {any} */ (projected).provider_hold.claude.targets[0]
        .next_probe_at
    ).toBe(resets_at + 60_000);
  });

  /**
   * One usage-limit hold whose target has been rearmed `rearm_count` times.
   *
   * @param {number} since
   * @param {number} rearm_count
   * @param {number|null} resets_at
   * @param {Record<string, unknown>} [extra] - More target fields.
   */
  function rearmedUsageQueue(since, rearm_count, resets_at, extra = {}) {
    return {
      ...getWorkerRuntime().queueStore.snapshot(WS),
      provider_hold: {
        claude: {
          since,
          generation: 1,
          targets: [
            {
              kind: 'usage_limit',
              model: 'opus',
              account: 'one@example.com',
              detail: 'usage_limit',
              last_error: 'usage limit',
              resets_at,
              rearm_count,
              attempt_ids: ['attempt-1'],
              ...extra
            }
          ]
        }
      }
    };
  }

  // UI-3v1h §9 흡수: 프로버에는 rearm·24h 상한이 없다 (UI-inge).
  test('projects the next probe of a usage limit rearmed three times', () => {
    const resets_at = Date.now() + 120_000;

    const projected = decorateQueue(
      WS,
      rearmedUsageQueue(Date.now(), 3, resets_at)
    );

    expect(
      /** @type {any} */ (projected).provider_hold.claude.targets[0]
        .next_probe_at
    ).toBe(resets_at + 60_000);
  });

  test('projects the next probe of a usage limit held past a day', () => {
    const resets_at = Date.now() + 120_000;

    const projected = decorateQueue(
      WS,
      rearmedUsageQueue(Date.now() - 25 * 60 * 60 * 1000, 0, resets_at)
    );

    expect(
      /** @type {any} */ (projected).provider_hold.claude.targets[0]
        .next_probe_at
    ).toBe(resets_at + 60_000);
  });

  test('prefers the probe time the prober persisted', () => {
    const raw = rearmedUsageQueue(Date.now(), 0, Date.now() + 120_000, {
      next_probe_at: 4242
    });

    const projected = decorateQueue(WS, raw);

    expect(
      /** @type {any} */ (projected).provider_hold.claude.targets[0]
        .next_probe_at
    ).toBe(4242);
  });

  test('projects another workspace target into a queue with no hold of its own', () => {
    const store = getWorkerRuntime().queueStore;
    const other = '/tmp/provider-outage-handler-other';
    store.appendAttempt(other, {
      expected_revision: store.snapshot(other).revision,
      attempt: { attempt_id: 'other-1', bead_id: 'O-1' }
    });
    store.updateAttempt(other, {
      attempt_id: 'other-1',
      patch: { runner: 'claude', model: 'opus', status: 'running' }
    });
    store.holdProviderAttempt(other, {
      attempt_id: 'other-1',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'one@example.com',
        detail: 'usage_limit',
        last_error: 'usage limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    });

    const projected = decorateQueue(WS, store.snapshot(WS));

    expect(/** @type {any} */ (projected).provider_hold.claude.targets).toEqual(
      [
        expect.objectContaining({
          account: 'one@example.com',
          origin: other,
          attempt_ids: []
        })
      ]
    );
  });

  test('projects normalized Claude account rows from the account catalog', async () => {
    __setWorkerAccountCatalogForTest({
      listClaude: vi.fn(async () => ({
        ok: true,
        accounts: [
          {
            email: 'one@example.com',
            alias: '업무',
            status: 'ok',
            windows: [{ key: '5h', pct: 20, resetsAt: null }],
            ignored: 'private'
          }
        ]
      }))
    });

    await __refreshWorkerAccountCatalogForTest();
    const projected = decorateQueue(
      WS,
      getWorkerRuntime().queueStore.snapshot(WS)
    );

    expect(/** @type {any} */ (projected).account_catalog).toEqual({
      claude: [
        {
          email: 'one@example.com',
          alias: '업무',
          status: 'ok',
          windows: [{ key: '5h', pct: 20, resetsAt: null }],
          active: false
        }
      ]
    });
  });

  test('omits the account catalog when its source fails', async () => {
    __setWorkerAccountCatalogForTest({
      listClaude: vi.fn(async () => ({ ok: false, reason: 'unavailable' }))
    });

    await __refreshWorkerAccountCatalogForTest();
    const projected = decorateQueue(
      WS,
      getWorkerRuntime().queueStore.snapshot(WS)
    );

    expect(projected).not.toHaveProperty('account_catalog');
  });
});

describe('worker attempt resume override handler', () => {
  test('rejects a malformed override without calling the scheduler', async () => {
    const socket = fakeSocket();
    const resume = vi.fn();
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { resume } })
    );
    const revision = getWorkerRuntime().queueStore.snapshot(WS).revision;

    await handleWorkerAttemptResume(
      socket,
      /** @type {any} */ ({
        id: 'resume-invalid',
        type: 'worker-attempt-resume',
        payload: {
          attempt_id: 'attempt-1',
          expected_revision: revision,
          exec_override: { runner: 'claude', extra: 'partial' }
        }
      })
    );

    expect(sent(socket)[0].payload).toMatchObject({
      resumed: false,
      reason: 'exec_override_invalid'
    });
    expect(resume).not.toHaveBeenCalled();
  });

  test('passes a normalized override and returns transcript fallback', async () => {
    const socket = fakeSocket();
    const resume = vi.fn(async () => ({
      ok: true,
      attempt_id: 'attempt-2',
      fallback: 'transcript_missing'
    }));
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { resume } })
    );
    const revision = getWorkerRuntime().queueStore.snapshot(WS).revision;

    await handleWorkerAttemptResume(
      socket,
      /** @type {any} */ ({
        id: 'resume-valid',
        type: 'worker-attempt-resume',
        payload: {
          attempt_id: 'attempt-1',
          expected_revision: revision,
          exec_override: {
            runner: ' claude ',
            model: ' opus-4.8 ',
            effort: ' xhigh ',
            claude_account: ' next@example.com '
          }
        }
      })
    );

    expect(resume).toHaveBeenCalledWith(WS, 'attempt-1', {
      continuation: undefined,
      decision_token: undefined,
      instructions: undefined,
      exec_override: {
        runner: 'claude',
        model: 'opus-4.8',
        effort: 'xhigh',
        claude_account: 'next@example.com'
      },
      job_retry_authorized: true
    });
    expect(sent(socket)[0].payload).toMatchObject({
      resumed: true,
      new_attempt_id: 'attempt-2',
      fallback: 'transcript_missing'
    });
  });
  test('forwards a trimmed codex account override', async () => {
    const socket = fakeSocket();
    const resume = vi.fn(async () => ({ ok: true, attempt_id: 'attempt-3' }));
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { resume } })
    );
    const revision = getWorkerRuntime().queueStore.snapshot(WS).revision;

    await handleWorkerAttemptResume(
      socket,
      /** @type {any} */ ({
        id: 'resume-codex-account',
        type: 'worker-attempt-resume',
        payload: {
          attempt_id: 'attempt-1',
          expected_revision: revision,
          exec_override: {
            runner: ' codex ',
            model: ' sol ',
            codex_account: ' acct-2 '
          }
        }
      })
    );

    expect(resume).toHaveBeenCalledWith(WS, 'attempt-1', {
      continuation: undefined,
      decision_token: undefined,
      instructions: undefined,
      exec_override: {
        runner: 'codex',
        model: 'sol',
        codex_account: 'acct-2'
      },
      job_retry_authorized: true
    });
  });
});

describe('worker provider probe-now handler', () => {
  /**
   * Register one attachment whose provider hold and probe seam are fixed. The
   * handler reads the hold for its CAS and delegates the firing decision.
   *
   * @param {number} since
   * @param {{ armed: number, eligible: number }} outcome
   */
  function attach(since, outcome) {
    const probeNow = vi.fn(() => outcome);
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        runtime: {
          queueStore: {
            snapshot: () => ({
              provider_hold: {
                claude: {
                  since,
                  generation: 1,
                  targets: [
                    {
                      kind: 'outage',
                      model: 'opus',
                      account: 'one@example.com'
                    }
                  ]
                }
              }
            })
          }
        },
        providerHealth: { probeNow }
      })
    );
    return probeNow;
  }

  /**
   * Send one probe-now request from a workspace-bound socket.
   *
   * @param {any} socket
   * @param {any} payload
   */
  async function call(socket, payload) {
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    await handleWorkerProviderProbeNow(
      socket,
      /** @type {any} */ ({
        id: 'probe-1',
        type: 'worker-provider-probe-now',
        payload
      })
    );
  }

  // RED 12 (spec §5)
  test('refuses a probe whose since no longer matches the hold', async () => {
    const socket = fakeSocket();
    const probeNow = attach(500, { armed: 1, eligible: 1 });

    await call(socket, { runner: 'claude', since: 499 });

    expect(sent(socket)[0].payload).toMatchObject({
      ok: false,
      reason: 'hold_changed'
    });
    expect(probeNow).not.toHaveBeenCalled();
  });

  // RED 13 (spec §5)
  test('refuses a probe with no eligible target', async () => {
    const socket = fakeSocket();
    attach(500, { armed: 0, eligible: 0 });

    await call(socket, { runner: 'claude', since: 500 });

    expect(sent(socket)[0].payload).toMatchObject({
      ok: false,
      reason: 'probe_ineligible'
    });
  });

  // RED 14 (spec §5)
  test('refuses a probe whose targets are all already running', async () => {
    const socket = fakeSocket();
    attach(500, { armed: 0, eligible: 2 });

    await call(socket, { runner: 'claude', since: 500 });

    expect(sent(socket)[0].payload).toMatchObject({
      ok: false,
      reason: 'probe_in_flight'
    });
  });

  // RED 15 (spec §5)
  test('replies with the armed count and the decorated queue', async () => {
    const socket = fakeSocket();
    const probeNow = attach(500, { armed: 2, eligible: 2 });

    await call(socket, { runner: 'claude', since: 500 });

    const payload = sent(socket)[0].payload;
    expect(probeNow).toHaveBeenCalledWith('claude');
    expect(payload).toMatchObject({ ok: true, armed: 2 });
    expect(payload.queue).toMatchObject({ revision: expect.any(Number) });
  });
});
