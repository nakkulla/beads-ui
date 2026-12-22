import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { codexAccountAuthFile } from '../worker/codex-account-home.js';
import { displayAccounts } from './codex-plan.js';

/** @param {string} workspace */
function account(workspace) {
  return {
    key: `user::${workspace}`,
    number: 1,
    email: 'same@example.org',
    alias: null,
    plan: 'unknown',
    active: false,
    status: 'ok',
    windows: [],
    fetchedAt: null,
    ageSeconds: null
  };
}

/**
 * @param {string} workspace
 * @param {Record<string, unknown>} [overrides]
 */
function login(workspace, overrides = {}) {
  const payload = {
    iat: 100,
    email: 'same@example.org',
    'https://api.openai.com/auth': {
      user_id: 'user',
      chatgpt_account_id: workspace,
      chatgpt_plan_type: 'sci_plus'
    },
    ...overrides
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return JSON.stringify({
    tokens: {
      id_token: `e30.${encoded}.sig`,
      account_id: workspace === 'two' ? 'one' : workspace
    }
  });
}

test('only opens the file of the row missing a list plan', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-'));
  const open = vi.spyOn(fs, 'open');
  try {
    const known = { ...account('one'), plan: 'new_plan_v2' };
    const missing = { ...account('two'), plan: null };

    const rows = await displayAccounts([known, missing], root, 200_000);

    expect(open.mock.calls.map(([file]) => file)).toEqual([
      codexAccountAuthFile(root, missing.key)
    ]);
    expect(rows).toEqual([known, missing]);
  } finally {
    open.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('isolates conflicting, missing and damaged login evidence from a valid workspace', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-'));
  const files = new Map([
    ['one', login('one')],
    ['two', login('two')],
    ['other', login('one')],
    ['broken', '{'],
    ['future', login('future', { iat: 301 })],
    ['undated', login('undated', { iat: null })],
    [
      'secret',
      login('secret', {
        'https://api.openai.com/auth': {
          user_id: 'user',
          chatgpt_account_id: 'secret',
          chatgpt_plan_type: 'sk-private.token'
        }
      })
    ]
  ]);
  const accounts = [...files.keys(), 'missing'].map(account);
  try {
    await fs.mkdir(path.join(root, 'accounts'));
    for (const [workspace, bytes] of files) {
      await fs.writeFile(
        codexAccountAuthFile(root, account(workspace).key),
        bytes
      );
    }

    const rows = await displayAccounts(accounts, root, 300_000);

    expect(rows[0]).toEqual({
      ...accounts[0],
      plan: null,
      lastPlan: { value: 'sci_plus', observedAt: '1970-01-01T00:01:40.000Z' }
    });
    expect(rows.slice(1)).toEqual(
      accounts.slice(1).map((row) => ({ ...row, plan: null }))
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ignores an oversized login file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-'));
  try {
    const row = { ...account('one'), plan: null };
    const file = codexAccountAuthFile(root, row.key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, login('one') + ' '.repeat(1024 * 1024));

    const rows = await displayAccounts([row], root, 200_000);

    expect(rows).toEqual([row]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
