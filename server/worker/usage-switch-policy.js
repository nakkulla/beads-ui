/**
 * @import { CandidateOrder, SwitchPreferences } from '../limit-policy-settings.js'
 * @typedef {{ key?: string, pct: number }} UsageWindow
 */

/**
 * Codex keys are derived from the reported minutes by `windowLabel`.
 * Claude and Gemini use the same two keys. agy also reports separate
 * Claude·GPT buckets whose headroom must be checked for a standby slot.
 *
 * @param {string|undefined} key
 * @param {Partial<SwitchPreferences>} [policy]
 * @returns {number|null}
 */
function periodThreshold(key, policy) {
  if (!policy) {
    return null;
  }
  if (key === '5h' || key === 'Claude·GPT 5h') {
    return policy.preempt_5h_pct ?? null;
  }
  if (key === '7d' || key === 'Claude·GPT 7d') {
    return policy.preempt_weekly_pct ?? null;
  }
  return null;
}

/**
 * @param {UsageWindow|null|undefined} window
 * @param {Parameters<typeof periodThreshold>[1]} policy
 * @param {number} [exhausted_pct]
 */
export function reachesSwitchThreshold(window, policy, exhausted_pct = 100) {
  if (!window || !Number.isFinite(window.pct)) {
    return false;
  }
  const threshold = periodThreshold(window.key, policy);
  return (
    window.pct >= exhausted_pct ||
    (threshold !== null && window.pct >= threshold)
  );
}

/**
 * Sort eligible candidates within one tier. Unknown weekly usage compares
 * after measured usage, with the allow list breaking ties in either case.
 *
 * @template T
 * @param {T[]} candidates
 * @param {string[]} allowed
 * @param {CandidateOrder|undefined} order
 * @param {(row: T) => string} keyOf
 * @param {(row: T) => UsageWindow[]|undefined} windowsOf
 */
export function orderSwitchCandidates(
  candidates,
  allowed,
  order,
  keyOf,
  windowsOf
) {
  const ranked = candidates.map((row) => {
    const weekly =
      order === 'weekly'
        ? windowsOf(row)?.find(
            (window) => window?.key === '7d' && Number.isFinite(window.pct)
          )?.pct
        : undefined;
    return {
      row,
      weekly: weekly ?? Infinity,
      position: allowed.indexOf(keyOf(row))
    };
  });
  ranked.sort((a, b) =>
    a.weekly === b.weekly ? a.position - b.position : a.weekly - b.weekly
  );
  return ranked.map(({ row }) => row);
}
