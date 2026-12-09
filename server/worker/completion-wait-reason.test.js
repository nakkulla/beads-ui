import { describe, expect, test } from 'vitest';
import {
  completionMetadataWaitReason,
  completionReviewWaitReason
} from './completion-wait-reason.js';

/**
 * @param {string} origin_reason
 * @param {string|null} last_error
 */
function waiting(origin_reason, last_error) {
  return {
    phase: 'waiting_metadata',
    auto_resolution: { class: 'metadata_watch', origin_reason, last_error }
  };
}

describe('worker/completion-wait-reason', () => {
  test('stops yielding once a review wait moves on to a missing spec id', () => {
    const intent = waiting('review_receipt_missing', 'spec_id_missing');

    const reason = completionReviewWaitReason(intent);

    expect(reason).toBeNull();
  });

  test('stops yielding once a review wait moves on to an unbacked receipt', () => {
    const intent = waiting(
      'review_receipt_stale',
      'receipt_unbacked:spec_missing'
    );

    const reason = completionReviewWaitReason(intent);

    expect(reason).toBeNull();
  });

  test('reads a review wait that a corrected spec id uncovered', () => {
    const intent = waiting('spec_id_missing', 'review_receipt_missing');

    const reason = completionReviewWaitReason(intent);

    expect(reason).toBe('review_receipt_missing');
  });

  test('keeps the review wait through an unreadable metadata check', () => {
    const intent = waiting(
      'review_receipt_missing',
      'metadata_check_unreadable'
    );

    const reason = completionReviewWaitReason(intent);

    expect(reason).toBe('review_receipt_missing');
  });

  test('reports the latest metadata verdict as the current wait reason', () => {
    const intent = waiting(
      'review_receipt_missing',
      'receipt_unbacked:spec_missing'
    );

    const reason = completionMetadataWaitReason(intent);

    expect(reason).toBe('receipt_unbacked:spec_missing');
  });

  test('reports no wait reason outside the metadata watch', () => {
    const intent = {
      phase: 'gating',
      auto_resolution: {
        class: 'retry',
        origin_reason: 'review_receipt_missing',
        last_error: null
      }
    };

    const reason = completionMetadataWaitReason(intent);

    expect(reason).toBeNull();
  });
});
