import { listAccountsFresh } from './claude-usage.js';
import { createSwitchCandidateHandler } from './codex-switch-candidate.js';

/** @param {import('./codex-switch-candidate.js').SwitchCandidateDeps} [deps] */
export function createClaudeSwitchCandidateHandler(deps = {}) {
  return createSwitchCandidateHandler('claude', {
    listAccounts: listAccountsFresh,
    ...deps
  });
}

export const claudeSwitchCandidateHandler =
  createClaudeSwitchCandidateHandler();
