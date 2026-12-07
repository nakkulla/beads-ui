import { createAccountCatalog } from '../account-catalog.js';

/** Build an isolated active Claude login for Worker launch tests. */
export function fixtureAccounts() {
  const email = 'worker@example.test';
  return {
    resolveCswapPath: () => '/fixture/cswap',
    acquireClaudeLaunch: async () => () => {},
    accountCatalog: createAccountCatalog({
      listClaude: async () => ({
        ok: true,
        active_key: email,
        accounts: [{ key: email, email }]
      }),
      listCodex: async () => ({ ok: true, active_key: null, accounts: [] })
    })
  };
}
