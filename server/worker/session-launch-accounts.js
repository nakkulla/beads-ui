/**
 * @typedef {{ claude_account?: string|null, cswap_path?: string, env?: Record<string, string> }} SessionAccounts
 */
import {
  balanceRunnerPending,
  reserveBalanceStart,
  withBalanceRunner
} from './balance-runtime.js';

/**
 * Build the account launch options for a Worker attempt.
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
 * Keep global account changes from racing a conversation's pane registration.
 *
 * @param {'claude'|'codex'|'agy'} runner
 * @param {() => Promise<import('./tmux-launcher.js').LaunchOutcome>} launch
 */
export async function launchOnActiveLogin(runner, launch) {
  const reservation = reserveBalanceStart(runner);
  let opened = false;
  try {
    const result = await (balanceRunnerPending(runner)
      ? withBalanceRunner(runner, launch)
      : launch());
    opened = result.session === 'launched';
    return result;
  } finally {
    if (opened) {
      // The caller records the pane after receiving its launch outcome.
      setImmediate(reservation.release);
    } else {
      reservation.release();
    }
  }
}
