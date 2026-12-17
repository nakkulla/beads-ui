import { expect, test } from 'vitest';
import { cleanupSkip } from './pr-failure-skip.js';

const sha = 'a'.repeat(40);

test.each([
  ['verify', 'user_request', null, true],
  ['deploy', 'user_request', 'cancelled:op', false],
  ['deploy', 'user_request', null, true],
  ['verify', 'interrupted', null, false],
  ['verify', 'timeout', null, false],
  ['verify', 'unknown', null, false]
])(
  'checks the %s cancellation %s with hold %s',
  (kind, cancellation_reason, hold_reason, allowed) => {
    const queue = /** @type {any} */ ({
      pr_wait: [
        {
          bead_id: 'A',
          pr_url: 'pr',
          cleanup_cursor: 'repo_operations',
          merge_sha: sha,
          cleanup_head_sha: sha,
          cleanup_target_sha: sha
        }
      ],
      cleanup_failed: {
        A: {
          step: 'repo_operations',
          [kind + '_operation_id']: 'op',
          reason: 'repo_operation_cancelled'
        }
      },
      repo_operations: {
        op: {
          repo_id: 'r',
          kind,
          state: 'cancelled',
          cancellation_reason,
          hold_reason,
          finished_at: 1,
          verify_stage: 'post_merge',
          verify_head_shas: [sha],
          target_sha: sha,
          effective_base_sha: sha,
          target_base: 'main',
          subjects: [{ bead_id: 'A', merged_sha: sha }]
        }
      }
    });

    const pin = cleanupSkip(queue, 'A', 'r');

    expect(!!pin).toBe(allowed);
  }
);
