import { describe, expect, test } from 'vitest';
import { REVIEW_HOLD_REASONS } from '../completion-wait-reason.js';
import { DISCARD_PHASES } from '../discard-phase.js';
import { RECORD_STAGES } from '../external-wait/contract.js';
import { CLASSIFIED_ATTEMPT_CAUSES } from '../failure-class.js';
import { CLEANUP_STEPS } from '../pr-actions.js';
import {
  COMPLETION_PHASES,
  INTERACTIVE_SESSION_KINDS,
  OPEN_ATTEMPT_STATUSES,
  REPO_OPERATION_CANCELLATIONS,
  REPO_OPERATION_HOLDS,
  REPO_OPERATION_KINDS,
  REPO_OPERATION_STATES,
  TERMINAL_ATTEMPT_STATUSES
} from '../queue-store.js';
import { FORCE_ACTIONS } from './actions.js';
import {
  FORCE_COVERAGE,
  FORCE_EXITS,
  FORCE_TARGET_IDS,
  coveredActions
} from './exits.js';
import {
  WAIVABLE_REVIEW_HOLDS,
  isWaivableReviewHold
} from './review-waiver.js';

/**
 * Each vocabulary comes from the module that writes or reads the value, so a
 * new value there without an exit here fails.
 *
 * @type {[string, Iterable<string>][]}
 */
const OWNED_VOCABULARIES = [
  ['attempt_status', [...OPEN_ATTEMPT_STATUSES, ...TERMINAL_ATTEMPT_STATUSES]],
  ['attempt_cause', CLASSIFIED_ATTEMPT_CAUSES],
  ['repo_operation_kind', REPO_OPERATION_KINDS],
  ['repo_operation_state', REPO_OPERATION_STATES],
  ['verify_stage', ['pre_merge', 'post_merge']],
  ['repo_operation_hold', REPO_OPERATION_HOLDS],
  ['repo_operation_cancellation', REPO_OPERATION_CANCELLATIONS],
  ['cleanup_step', CLEANUP_STEPS],
  ['completion_phase', COMPLETION_PHASES],
  ['merge_hold', REVIEW_HOLD_REASONS],
  [
    'review_hold',
    [
      ...[...REVIEW_HOLD_REASONS].filter(isWaivableReviewHold),
      ...WAIVABLE_REVIEW_HOLDS
    ]
  ],
  ['discard_phase', DISCARD_PHASES],
  ['conversation_kind', INTERACTIVE_SESSION_KINDS],
  ['external_wait_stage', RECORD_STAGES]
];

describe('force exit table', () => {
  test.each(OWNED_VOCABULARIES)(
    'gives every %s a forced way out',
    (vocabulary, values) => {
      const uncovered = [...values].filter(
        (value) => !coveredActions(vocabulary, value)?.length
      );

      expect(uncovered).toEqual([]);
    }
  );

  test('names only operations its target declares', () => {
    const undeclared = Object.entries(FORCE_COVERAGE).flatMap(
      ([vocabulary, { target, values }]) =>
        Object.entries(values).flatMap(([value, actions]) =>
          actions
            .filter((action) => !Object.hasOwn(FORCE_EXITS[target], action))
            .map((action) => `${vocabulary}.${value}: ${target}.${action}`)
        )
    );

    expect(undeclared).toEqual([]);
  });

  test('has work behind every operation and no operation beside the table', () => {
    const declared = Object.entries(FORCE_EXITS).flatMap(([kind, actions]) =>
      Object.keys(actions).map((action) => `${kind}.${action}`)
    );

    expect(Object.keys(FORCE_ACTIONS).sort()).toEqual(declared.sort());
  });

  test('declares an identifier for every target kind', () => {
    expect(Object.keys(FORCE_TARGET_IDS).sort()).toEqual(
      Object.keys(FORCE_EXITS).sort()
    );
  });
});
