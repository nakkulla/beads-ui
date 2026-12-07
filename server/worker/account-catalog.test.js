import { describe, expect, test, vi } from 'vitest';
import { createAccountCatalog } from './account-catalog.js';

/**
 * @param {any} claude_result
 * @param {any} codex_result
 */
function catalogWith(claude_result, codex_result) {
  return createAccountCatalog({
    listClaude: vi.fn().mockResolvedValue(claude_result),
    listCodex: vi.fn().mockResolvedValue(codex_result)
  });
}

describe('worker/account-catalog', () => {
  test('lists Claude rows with usage fields intact', async () => {
    const account = {
      key: 'a@example.com',
      number: 2,
      email: 'a@example.com',
      status: 'ok',
      windows: [{ key: '5h', pct: 10, resetsAt: null }]
    };
    const catalog = catalogWith(
      { ok: true, accounts: [account], active_key: account.key },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.listClaude();

    expect(result).toEqual({
      ok: true,
      accounts: [account],
      active_key: account.key
    });
  });

  test('rejects an unavailable Claude account list', async () => {
    const catalog = catalogWith(
      { ok: false, error: 'offline' },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.listClaude();

    expect(result).toEqual({
      ok: false,
      reason: 'claude_account_list_unavailable'
    });
  });

  test('resolves one Claude email', async () => {
    const account = { key: 'a@example.com', email: 'a@example.com' };
    const catalog = catalogWith(
      { ok: true, accounts: [account], active_key: null },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.resolveClaude('a@example.com');

    expect(result).toEqual({ ok: true, account });
  });

  test('rejects an unknown Claude email', async () => {
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.resolveClaude('missing@example.com');

    expect(result).toEqual({
      ok: false,
      reason: 'claude_account_unknown'
    });
  });

  test('rejects an ambiguous Claude email', async () => {
    const duplicate = { key: 'same@example.com', email: 'same@example.com' };
    const catalog = catalogWith(
      { ok: true, accounts: [duplicate, duplicate], active_key: null },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.resolveClaude('same@example.com');

    expect(result).toEqual({
      ok: false,
      reason: 'claude_account_ambiguous'
    });
  });

  test('rejects an unavailable Claude list', async () => {
    const catalog = catalogWith(
      { ok: false, error: 'offline' },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.resolveClaude('a@example.com');

    expect(result).toEqual({
      ok: false,
      reason: 'claude_account_list_unavailable'
    });
  });

  test('reads the active Claude row with usage windows', async () => {
    const account = {
      key: 'active@example.com',
      email: 'active@example.com',
      status: 'ok',
      windows: [{ pct: 90, resetsAt: '2026-09-04T11:00:00Z' }]
    };
    const catalog = catalogWith(
      {
        ok: true,
        accounts: [account],
        active_key: 'active@example.com'
      },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.activeClaude();

    expect(result).toEqual({ ok: true, account });
  });

  test('fails closed when the active Claude row is unavailable', async () => {
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.activeClaude();

    expect(result).toEqual({
      ok: false,
      reason: 'claude_active_account_unavailable'
    });
  });

  test('reads a changed Claude login at launch even while the cached account remains available', async () => {
    const previous = { key: 'a@example.com', email: 'a@example.com' };
    const current = { key: 'b@example.com', email: 'b@example.com' };
    const catalog = createAccountCatalog({
      listClaude: async () => ({
        ok: true,
        accounts: [previous, current],
        active_key: previous.key
      }),
      listClaudeFresh: async () => ({
        ok: true,
        accounts: [previous, current],
        active_key: current.key
      }),
      listCodex: async () => ({ ok: true, accounts: [], active_key: null })
    });

    const result = await catalog.activeClaude({ fresh: true });

    expect(result).toEqual({ ok: true, account: current });
  });

  test('resolves one Codex key', async () => {
    const account = { key: 'acct-1', email: 'a@example.com' };
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: true, accounts: [account], active_key: null }
    );

    const result = await catalog.resolveCodex('acct-1');

    expect(result).toEqual({ ok: true, account });
  });

  test('rejects an unknown Codex key', async () => {
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: true, accounts: [], active_key: null }
    );

    const result = await catalog.resolveCodex('missing');

    expect(result).toEqual({ ok: false, reason: 'codex_account_unknown' });
  });

  test('rejects an unavailable Codex list', async () => {
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: false, error: 'offline' }
    );

    const result = await catalog.resolveCodex('acct-1');

    expect(result).toEqual({
      ok: false,
      reason: 'codex_account_list_unavailable'
    });
  });

  test('hands Claude observers the rows and the active key', async () => {
    const account = { key: 'a@example.com', email: 'a@example.com' };
    const catalog = catalogWith(
      { ok: true, accounts: [account], active_key: account.key },
      { ok: true, accounts: [], active_key: null }
    );
    const observer = vi.fn();
    catalog.subscribeClaude(observer);

    await catalog.listClaude();

    expect(observer).toHaveBeenCalledExactlyOnceWith([account], account.key);
  });

  test('hands Codex observers the rows and the active key', async () => {
    const account = { key: 'acct-1', email: 'codex@example.com' };
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: true, accounts: [account], active_key: 'acct-1' }
    );
    const observer = vi.fn();
    catalog.subscribeCodex(observer);

    await catalog.listCodex();

    expect(observer).toHaveBeenCalledExactlyOnceWith([account], 'acct-1');
  });

  test('stops telling an unsubscribed Codex observer', async () => {
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: true, accounts: [], active_key: 'acct-1' }
    );
    const observer = vi.fn();
    const unsubscribe = catalog.subscribeCodex(observer);
    unsubscribe();

    await catalog.listCodex();

    expect(observer).not.toHaveBeenCalled();
  });

  test('tells no Codex observer about an unavailable list', async () => {
    const catalog = catalogWith(
      { ok: true, accounts: [], active_key: null },
      { ok: false, error: 'offline' }
    );
    const observer = vi.fn();
    catalog.subscribeCodex(observer);

    await catalog.listCodex();

    expect(observer).not.toHaveBeenCalled();
  });
});
