/**
 * @typedef {{ claude_account?: string|null, cswap_path?: string, env?: Record<string, string>, balance?: import('./balance-account.js').BalanceCandidate }} SessionAccounts
 * @typedef {(workspace: string, bead_id: string|null, runner: string, balance?: boolean) => Promise<SessionAccounts|null>} ResolveSessionAccounts
 * @typedef {Pick<import('./tmux-launcher.js').LaunchInput, 'env'|'wrapper'>} AccountOptions
 * @typedef {import('./tmux-launcher.js').LaunchOutcome} LaunchOutcome
 * @typedef {(options: AccountOptions) => Promise<LaunchOutcome>} Launch
 * @typedef {AccountOptions & { launchWithAccounts?: (launch: Launch) => Promise<LaunchOutcome> }} ManagedAccountOptions
 */
import { activeSwitchSettingsOf } from '../limit-policy-settings.js';
import { evaluateAgyBalance } from './agy-active-account.js';
import { balanceEnabled } from './balance-account.js';
import {
  balanceRunnerPending,
  reportBalance,
  reserveBalanceStart,
  withBalanceRunner
} from './balance-runtime.js';
import { dispatchCatalog } from './runner/index.js';

/**
 * Use the same account transport for Worker and conversation windows.
 *
 * @param {SessionAccounts} accounts
 * @param {string} runner
 * @returns {Pick<import('./tmux-launcher.js').LaunchInput, 'env'|'wrapper'>}
 */
export function sessionLaunchAccountOptions(accounts, runner) {
  return {
    ...(accounts.env ? { env: accounts.env } : {}),
    ...(runner === 'claude' && accounts.claude_account && accounts.cswap_path
      ? {
          wrapper: {
            executable: accounts.cswap_path,
            args: ['run', accounts.claude_account, '--share-history', '--']
          }
        }
      : {})
  };
}

/**
 * Conversation windows retain the active login if account resolution fails.
 *
 * @param {ResolveSessionAccounts|undefined} resolveAccounts
 * @param {string} workspace
 * @param {string|null} bead_id
 * @param {string} runner
 * @param {boolean} [fresh]
 * @returns {Promise<ManagedAccountOptions>}
 */
export async function resolveSessionLaunchOptions(
  resolveAccounts,
  workspace,
  bead_id,
  runner,
  fresh = false
) {
  if (runner !== 'claude' && runner !== 'codex' && runner !== 'agy') {
    return readAccountOptions(resolveAccounts, workspace, bead_id, runner);
  }
  if (
    !balanceEnabled(activeSwitchSettingsOf(runner)) &&
    !balanceRunnerPending(runner)
  ) {
    return readAccountOptions(resolveAccounts, workspace, bead_id, runner);
  }
  return {
    async launchWithAccounts(launch) {
      const reservation = reserveBalanceStart(runner);
      let opened = false;
      try {
        return await withBalanceRunner(runner, async () => {
          if (runner === 'agy' && fresh) {
            let model = null;
            try {
              model = dispatchCatalog().runners.agy?.default_model ?? null;
            } catch {
              // Keep the current login if the launch catalog is unreadable.
            }
            await evaluateAgyBalance(model, {
              launch: true,
              reservation: reservation.id,
              serialized: true
            });
          }
          const accounts = await readAccounts(
            resolveAccounts,
            workspace,
            bead_id,
            runner,
            fresh
          );
          const result = await launch(
            accounts ? sessionLaunchAccountOptions(accounts, runner) : {}
          );
          opened = result.session === 'launched';
          if (opened && accounts?.balance) {
            const candidate = accounts.balance;
            reportBalance(
              runner,
              {
                reason: candidate.reused ? 'reuse' : 'lower_weekly_usage',
                account: candidate.key,
                credit_mode: candidate.credit_mode,
                scope: 'launch'
              },
              candidate
            );
          }
          return result;
        });
      } finally {
        releaseAfterLaunch(reservation, opened);
      }
    }
  };
}

/**
 * @param {ResolveSessionAccounts|undefined} resolver
 * @param {string} workspace
 * @param {string|null} bead_id
 * @param {string} runner
 */
async function readAccountOptions(resolver, workspace, bead_id, runner) {
  const accounts = await readAccounts(
    resolver,
    workspace,
    bead_id,
    runner,
    false
  );
  return accounts ? sessionLaunchAccountOptions(accounts, runner) : {};
}

/**
 * @param {ResolveSessionAccounts|undefined} resolveAccounts
 * @param {string} workspace
 * @param {string|null} bead_id
 * @param {string} runner
 * @param {boolean} balance
 */
async function readAccounts(
  resolveAccounts,
  workspace,
  bead_id,
  runner,
  balance
) {
  if (!resolveAccounts) {
    return null;
  }
  try {
    return balance
      ? await resolveAccounts(workspace, bead_id, runner, true)
      : await resolveAccounts(workspace, bead_id, runner);
  } catch {
    return null;
  }
}

/**
 * @param {ManagedAccountOptions} accounts
 * @param {'claude'|'codex'|'agy'} runner
 * @param {Launch} launch
 */
export async function launchWithSessionAccounts(accounts, runner, launch) {
  if (accounts.launchWithAccounts) {
    return accounts.launchWithAccounts(launch);
  }
  const reservation = reserveBalanceStart(runner);
  let opened = false;
  try {
    const result = await (balanceRunnerPending(runner)
      ? withBalanceRunner(runner, () => launch(accounts))
      : launch(accounts));
    opened = result.session === 'launched';
    return result;
  } finally {
    releaseAfterLaunch(reservation, opened);
  }
}

/**
 * @param {ReturnType<typeof reserveBalanceStart>} reservation
 * @param {boolean} opened
 */
function releaseAfterLaunch(reservation, opened) {
  if (opened) {
    // The caller records the pane after receiving its launch outcome.
    setImmediate(reservation.release);
  } else {
    reservation.release();
  }
}
