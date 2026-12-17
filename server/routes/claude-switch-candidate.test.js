import { expect, test, vi } from 'vitest';
import { createClaudeSwitchCandidateHandler } from './claude-switch-candidate.js';

const request = {
  root_dir: '/repo',
  provider: 'claude',
  model: 'opus',
  failed_account_number: 2,
  tried: [1, 2],
  limit_kind: 'account'
};

/** @param {Record<string, unknown>} [body]
 * @param {string} [mode] */
async function lookup(body = request, mode = 'switch') {
  const accounts = [1, 2, 3, 4, 5, 6].map((number) => ({
    key: number + '@example.invalid',
    email: number + '@example.invalid',
    number,
    status: 'ok',
    windows: [{ pct: number === 3 ? 100 : 2, resetsAt: null }]
  }));
  const handler = createClaudeSwitchCandidateHandler({
    workspaceKeyOf: (root) => (root === '/repo' ? root : null),
    queueSnapshot: () => ({
      provider_limit_policy: {
        claude: { mode, accounts: accounts.slice(0, 5).map((row) => row.key) }
      },
      provider_hold: {
        claude: { targets: [{ kind: 'usage_limit', account: accounts[3].key }] }
      }
    }),
    listAccounts: async () => ({
      ok: true,
      accounts,
      active_key: accounts[4].key
    })
  });
  const json = vi.fn();
  const status = vi.fn((/** @type {number} */ code) => ({ code, json }));
  await handler(
    /** @type {any} */ ({ body }),
    /** @type {any} */ ({ status, set: vi.fn() }),
    vi.fn()
  );
  return { status: status.mock.calls[0][0], body: json.mock.calls[0][0] };
}

test('selects the next permitted Claude number for a leaf on another active login', async () => {
  const result = await lookup();

  expect(result).toEqual({
    status: 200,
    body: {
      ok: true,
      decision: 'switch',
      account_number: 5,
      credit_mode: false,
      reason: 'window'
    }
  });
});

test('distinguishes disabled switching from exhausted Claude candidates', async () => {
  const disabled = await lookup(request, 'wait');
  const depleted = await lookup({ ...request, tried: [1, 2, 5] });

  expect([disabled.body.reason, depleted.body.reason]).toEqual([
    'policy_wait',
    'no_candidate'
  ]);
});

test.each([
  { provider: 'codex' },
  { tried: [1] },
  { limit_kind: 'workspace_credits' },
  { root_dir: '/other' }
])('rejects invalid Claude lookup %o', async (patch) => {
  const result = await lookup({ ...request, ...patch });

  expect(result.status).toBe(400);
});
