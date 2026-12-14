import { describe, expect, test } from 'vitest';
import {
  PLACEMENT_PREFER_QUESTION,
  PLACEMENT_QUESTION,
  PLACEMENT_QUESTIONS,
  PLACEMENT_QUESTION_VERSION
} from './question.js';

/** The last four-choice request. */
const PREVIOUS_VERSION = '3b6a955ad445';

describe('placement question', () => {
  test('invalidates answers from the four-choice request', () => {
    expect(PLACEMENT_QUESTION_VERSION).not.toBe(PREVIOUS_VERSION);
  });

  test('carries the order question and the preference question', () => {
    const names = Object.keys(PLACEMENT_QUESTIONS);

    expect(names).toEqual([PLACEMENT_QUESTION, PLACEMENT_PREFER_QUESTION]);
  });

  test('offers three preference choices in A/B orientation', () => {
    const question = PLACEMENT_QUESTIONS[PLACEMENT_PREFER_QUESTION];

    const choices = Object.keys(question.criteria);

    expect(question.type).toBe('choice');
    expect(choices).toEqual([
      'a_better_first',
      'b_better_first',
      'no_preference'
    ]);
  });

  test('accepts separate merge-only and semantic conflict answers', () => {
    const choices = Object.keys(
      PLACEMENT_QUESTIONS[PLACEMENT_QUESTION].criteria
    );

    expect(choices).toContain('merge_only');
    expect(choices).toContain('conflict');
  });
});
