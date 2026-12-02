import {
  isImplementationAttempt,
  latestImplementationAttempts
} from '../../app/utils/active-attempts.js';

/**
 * Repair runs occupy a Worker slot but carry no implementation provenance.
 *
 * @param {any} attempt
 */
export function isImplementationSource(attempt) {
  return isImplementationAttempt(attempt) && attempt.verify_repair !== true;
}

/** @param {Record<string, any>} attempts */
export function latestImplementationSources(attempts) {
  return latestImplementationAttempts(
    Object.fromEntries(
      Object.entries(attempts).filter(([, attempt]) =>
        isImplementationSource(attempt)
      )
    )
  );
}
