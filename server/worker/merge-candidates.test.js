/**
 * The overlay the merge lane is judged from (UI-7agi §2) — and specifically
 * what it must NOT resurrect (UI-wwby §2).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  completionIntentSeed,
  mergeQueueCandidates,
  overlaidPrWait
} from './merge-candidates.js';
import { createQueueStore } from './queue-store.js';
import { getWorkerRuntime } from './runtime.js';

const WS = '/tmp/example-workspace/merge-candidates';
/** What an observation carries once it read an issue without the mark. */
const NOTHING_PENDING = { pending: false, reason: null };

/**
 * @param {'present'|'absent'|'invalid'} declaration_state
 */
function verifyPolicy(declaration_state) {
  return { declaration_state, base_sha: 'b'.repeat(40) };
}

/**
 * @param {{ pr_wait?: any[], queue?: any[], done?: any[], merge_queue?: any }} lanes
 */
function queueOf(lanes) {
  return {
    pr_wait: lanes.pr_wait || [],
    queue: lanes.queue || [],
    done: lanes.done || [],
    merge_queue: lanes.merge_queue === undefined ? [] : lanes.merge_queue
  };
}

/**
 * @param {string[]} bead_ids
 */
function registry(bead_ids) {
  getWorkerRuntime().externalPrs.replace(
    WS,
    bead_ids.map((bead_id, i) => ({
      bead_id,
      pr_url: `https://github.com/o/r/pull/${i + 1}`,
      pr_number: i + 1
    }))
  );
}

beforeEach(() => {
  getWorkerRuntime().externalPrs.clear();
});

afterEach(() => {
  getWorkerRuntime().externalPrs.clear();
});

describe('worker/merge-candidates — overlaidPrWait', () => {
  test('lays an external row over an empty lane', () => {
    registry(['UI-9']);

    expect(overlaidPrWait(WS, queueOf({}))).toEqual([
      { bead_id: 'UI-9', external: true }
    ]);
  });

  test('yields to the durable pr_wait entry for the same bead', () => {
    registry(['UI-1']);

    expect(
      overlaidPrWait(WS, queueOf({ pr_wait: [{ bead_id: 'UI-1' }] }))
    ).toEqual([{ bead_id: 'UI-1', external: false }]);
  });

  // UI-wwby §2 — the registry is replaced whole every poller tick, so it stays
  // stale for up to one period after a bead merges out of `pr_wait`. Without
  // this the stale row put a `done` bead back in front of the merge queue.
  test('yields to a bead already in done', () => {
    registry(['UI-1']);

    expect(
      overlaidPrWait(WS, queueOf({ done: [{ bead_id: 'UI-1' }] }))
    ).toEqual([]);
  });

  test('yields to a bead already in the waiting queue', () => {
    registry(['UI-1']);

    expect(
      overlaidPrWait(WS, queueOf({ queue: [{ bead_id: 'UI-1' }] }))
    ).toEqual([]);
  });

  test('keeps external rows that belong to no lane at all', () => {
    registry(['UI-1', 'UI-9']);

    expect(
      overlaidPrWait(WS, queueOf({ done: [{ bead_id: 'UI-1' }] }))
    ).toEqual([{ bead_id: 'UI-9', external: true }]);
  });

  // UI-17mj §2.1 — the scan drops a bead the worker is running, so a
  // conflict-resolution session used to erase its own row from the lane. The
  // queue item is the evidence that outlives that window.
  test('emits a merge_queue bead the registry no longer carries', () => {
    registry([]);

    expect(
      overlaidPrWait(WS, queueOf({ merge_queue: [{ bead_id: 'UI-7' }] }))
    ).toEqual([{ bead_id: 'UI-7', external: true }]);
  });

  test('yields a merge_queue bead to the durable pr_wait entry', () => {
    registry([]);

    expect(
      overlaidPrWait(
        WS,
        queueOf({
          pr_wait: [{ bead_id: 'UI-7' }],
          merge_queue: [{ bead_id: 'UI-7' }]
        })
      )
    ).toEqual([{ bead_id: 'UI-7', external: false }]);
  });

  test('yields a merge_queue bead already sitting in the waiting queue', () => {
    registry([]);

    expect(
      overlaidPrWait(
        WS,
        queueOf({
          queue: [{ bead_id: 'UI-7' }],
          merge_queue: [{ bead_id: 'UI-7' }]
        })
      )
    ).toEqual([]);
  });

  test('yields a merge_queue bead already sitting in done', () => {
    registry([]);

    expect(
      overlaidPrWait(
        WS,
        queueOf({
          done: [{ bead_id: 'UI-7' }],
          merge_queue: [{ bead_id: 'UI-7' }]
        })
      )
    ).toEqual([]);
  });

  test('emits one row for a bead the registry and the merge queue both hold', () => {
    registry(['UI-7']);

    expect(
      overlaidPrWait(WS, queueOf({ merge_queue: [{ bead_id: 'UI-7' }] }))
    ).toEqual([{ bead_id: 'UI-7', external: true }]);
  });

  test('emits one row for a bead listed twice in the merge queue', () => {
    registry([]);

    expect(
      overlaidPrWait(
        WS,
        queueOf({ merge_queue: [{ bead_id: 'UI-7' }, { bead_id: 'UI-7' }] })
      )
    ).toEqual([{ bead_id: 'UI-7', external: true }]);
  });

  test('ignores a merge_queue entry with no bead id', () => {
    registry([]);

    expect(
      overlaidPrWait(
        WS,
        queueOf({ merge_queue: [{ bead_id: '' }, { note: 'x' }, null] })
      )
    ).toEqual([]);
  });

  test('ignores a merge_queue that is not an array', () => {
    registry([]);

    expect(
      overlaidPrWait(WS, queueOf({ merge_queue: { bead_id: 'UI-7' } }))
    ).toEqual([]);
  });

  test('emits a pr_wait entry even when another lane also holds it', () => {
    // A corrupted snapshot must still render its lane: the overlay widened its
    // YIELD set, not the rule for what `pr_wait` itself contributes.
    expect(
      overlaidPrWait(
        WS,
        queueOf({ pr_wait: [{ bead_id: 'UI-1' }], done: [{ bead_id: 'UI-1' }] })
      )
    ).toEqual([{ bead_id: 'UI-1', external: false }]);
  });
});

/** @type {Array<[string, 'empty'|'ok', null|'fail', string|null]>} */
describe('worker/merge-candidates — automatic review holds', () => {
  test.each([
    { state: 'missing', eligible: true },
    { state: 'stale', eligible: true },
    { state: 'shared_spec_unavailable', eligible: true },
    { state: 'shared_spec_changed', eligible: true },
    { state: 'invalid', eligible: true },
    { state: 'undetermined', eligible: false },
    { state: 'spec_id_missing', eligible: false }
  ])('judges $state for automatic review enrollment', ({ state, eligible }) => {
    const bead_id = 'UI-review';
    const head_sha = 'a'.repeat(40);
    getWorkerRuntime().prObservations.record(WS, bead_id, {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: bead_id,
        head_sha,
        base_ref: 'main'
      },
      review_receipt: {
        state: /** @type {import('./merge-gate.js').CurrentState} */ (state),
        head_sha
      },
      merge_decision: NOTHING_PENDING
    });

    const candidates = mergeQueueCandidates(
      WS,
      { pr_wait: [{ bead_id }] },
      verifyPolicy('absent'),
      { include_review_holds: true }
    );

    expect(candidates).toEqual(
      eligible ? [{ bead_id, external: false, review_hold: true }] : []
    );
  });
});

describe('worker/merge-candidates — completion repair intake', () => {
  test('excludes a session PR while a repair slot is reserved', () => {
    const bead_id = 'UI-reserved';
    const url = 'https://github.com/o/r/pull/811';
    const head_sha = 'a'.repeat(40);
    getWorkerRuntime().prObservations.record(WS, bead_id, {
      pr: {
        number: 811,
        url,
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: bead_id,
        head_sha,
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha },
      merge_decision: NOTHING_PENDING,
      session_base_sha: 'b'.repeat(40)
    });
    const queue = { pr_wait: [{ bead_id, external: true }] };
    expect(
      mergeQueueCandidates(WS, queue, verifyPolicy('absent'))
    ).toMatchObject([{ bead_id }]);

    const result = mergeQueueCandidates(
      WS,
      {
        ...queue,
        verify_repairs: {
          [url]: { bead_id, count: 0, reservation: { attempt_id: 'repair' } }
        }
      },
      verifyPolicy('absent')
    );

    expect(result).toEqual([]);
  });
  test.each(['missing', 'sha_stale', 'receipt_stale'])(
    'excludes a verify %s waiting row',
    (kind) => {
      const runtime = getWorkerRuntime();
      const bead_id = `UI-pending-${kind}`;
      runtime.prObservations.record(WS, bead_id, {
        pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: bead_id,
          head_sha: 'a'.repeat(40),
          base_ref: 'main'
        },
        review_receipt: { state: 'current', head_sha: 'a'.repeat(40) },
        merge_decision: NOTHING_PENDING
      });
      if (kind !== 'missing') {
        runtime.prObservations.recordVerify(WS, bead_id, {
          effective_base_sha: (kind === 'receipt_stale' ? 'c' : 'b').repeat(40),
          head_sha: (kind === 'sha_stale' ? 'd' : 'a').repeat(40),
          ok: false,
          reason: 'script_failed',
          at: 1
        });
      }

      const result = mergeQueueCandidates(
        WS,
        { pr_wait: [{ bead_id }], attempts: {}, cleanup_failed: {} },
        verifyPolicy('present')
      );

      expect(result).toEqual([]);
    }
  );
  test('excludes a merged external row until cleanup has failed', () => {
    getWorkerRuntime().prObservations.record(WS, 'EXT-1', {
      pr: {
        number: 2,
        url: 'https://github.com/o/r/pull/2',
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: 'EXT-1',
        head_sha: 'b'.repeat(40),
        base_ref: 'main',
        merged_sha: 'c'.repeat(40)
      }
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'EXT-1', external: true }],
        attempts: {},
        cleanup_failed: {}
      },
      verifyPolicy('absent')
    );

    expect(result).toEqual([]);
  });

  test('includes a merged external row after cleanup has failed', () => {
    getWorkerRuntime().prObservations.record(WS, 'EXT-1', {
      pr: {
        number: 2,
        url: 'https://github.com/o/r/pull/2',
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: 'EXT-1',
        head_sha: 'b'.repeat(40),
        base_ref: 'main',
        merged_sha: 'c'.repeat(40)
      }
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'EXT-1', external: true }],
        attempts: {},
        cleanup_failed: {
          'EXT-1': { step: 'base_containment', reason: 'base_fetch_failed' }
        }
      },
      verifyPolicy('absent')
    );

    expect(result).toEqual([{ bead_id: 'EXT-1', external: true }]);
  });

  test.each(['verify_cmd_failed', 'script_failed'])(
    'enrolls a worker-owned %s verify failure',
    (reason) => {
      const runtime = getWorkerRuntime();
      runtime.prObservations.record(WS, 'UI-1', {
        pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: 'UI-1',
          head_sha: 'a'.repeat(40),
          base_ref: 'main'
        },
        review_receipt: { state: 'current', head_sha: 'a'.repeat(40) },
        merge_decision: NOTHING_PENDING
      });
      runtime.prObservations.recordVerify(WS, 'UI-1', {
        effective_base_sha: 'b'.repeat(40),
        head_sha: 'a'.repeat(40),
        ok: false,
        reason,
        at: 1
      });

      const result = mergeQueueCandidates(
        WS,
        {
          pr_wait: [{ bead_id: 'UI-1' }],
          attempts: {},
          cleanup_failed: {}
        },
        verifyPolicy('present')
      );

      expect(result).toEqual([
        { bead_id: 'UI-1', external: false, repairable: true }
      ]);
    }
  );

  test.each(['verify_cmd_failed', 'script_failed'])(
    'excludes an external %s failure',
    (reason) => {
      const runtime = getWorkerRuntime();
      runtime.prObservations.record(WS, 'EXT-1', {
        pr: {
          number: 2,
          url: 'https://github.com/o/r/pull/2',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: 'EXT-1',
          head_sha: 'b'.repeat(40),
          base_ref: 'main'
        },
        review_receipt: { state: 'current', head_sha: 'b'.repeat(40) },
        merge_decision: NOTHING_PENDING
      });
      runtime.prObservations.recordVerify(WS, 'EXT-1', {
        head_sha: 'b'.repeat(40),
        ok: false,
        reason,
        at: 1
      });

      expect(
        mergeQueueCandidates(
          WS,
          {
            pr_wait: [{ bead_id: 'EXT-1', external: true }],
            attempts: {},
            cleanup_failed: {}
          },
          verifyPolicy('present')
        )
      ).toEqual([]);
    }
  );

  test('includes a worker-owned repairable post-merge verify failure', () => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        merged_sha: 'c'.repeat(40)
      }
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'UI-1' }],
        attempts: {},
        cleanup_failed: {
          'UI-1': {
            step: 'post_merge_verify',
            reason: 'verify_cmd_failed'
          }
        }
      },
      verifyPolicy('present')
    );

    expect(result).toEqual([
      { bead_id: 'UI-1', external: false, repairable: true }
    ]);
  });

  test('excludes a clean row whose implementation review is stale', () => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main'
      },
      review_receipt: { state: 'stale', head_sha: 'a'.repeat(40) },
      merge_decision: NOTHING_PENDING
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'UI-1' }],
        attempts: {},
        cleanup_failed: {}
      },
      verifyPolicy('absent')
    );

    expect(result).toEqual([]);
  });

  test('excludes an old-base verify receipt after the repo-ops base advances', () => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha: 'a'.repeat(40) },
      merge_decision: NOTHING_PENDING
    });
    runtime.prObservations.recordVerify(WS, 'UI-1', {
      effective_base_sha: 'b'.repeat(40),
      head_sha: 'a'.repeat(40),
      ok: true,
      reason: 'ok',
      at: 1
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'UI-1' }],
        attempts: {},
        cleanup_failed: {}
      },
      {
        declaration_state: 'present',
        base_sha: 'c'.repeat(40)
      }
    );

    expect(result).toEqual([]);
  });

  test('excludes a clean row when repo-ops policy is invalid', () => {
    getWorkerRuntime().prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha: 'a'.repeat(40) },
      merge_decision: NOTHING_PENDING
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'UI-1' }],
        attempts: {},
        cleanup_failed: {}
      },
      verifyPolicy('invalid')
    );

    expect(result).toEqual([]);
  });

  test('excludes a worker conflict when repo-ops policy is invalid', () => {
    getWorkerRuntime().prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'CONFLICTING',
        merge_state_status: 'DIRTY',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha: 'a'.repeat(40) },
      merge_decision: NOTHING_PENDING
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'UI-1' }],
        attempts: {},
        cleanup_failed: {}
      },
      verifyPolicy('invalid')
    );

    expect(result).toEqual([]);
  });

  test.each(['absent', 'present'])(
    'keeps a worker conflict when repo-ops policy is %s',
    (declaration_state) => {
      getWorkerRuntime().prObservations.record(WS, 'UI-1', {
        pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          mergeable: 'CONFLICTING',
          merge_state_status: 'DIRTY',
          head_ref: 'UI-1',
          head_sha: 'a'.repeat(40),
          base_ref: 'main'
        },
        review_receipt: { state: 'current', head_sha: 'a'.repeat(40) },
        merge_decision: NOTHING_PENDING
      });

      const result = mergeQueueCandidates(
        WS,
        {
          pr_wait: [{ bead_id: 'UI-1' }],
          attempts: {},
          cleanup_failed: {}
        },
        verifyPolicy(/** @type {'absent'|'present'} */ (declaration_state))
      );

      expect(result).toEqual([{ bead_id: 'UI-1', external: false }]);
    }
  );

  test('includes a worker-owned verified Adapter regression', () => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        merged_sha: 'c'.repeat(40)
      }
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'UI-1' }],
        attempts: {},
        cleanup_failed: {
          'UI-1': {
            step: 'deploy',
            reason: 'deploy_failed',
            failure_code: 'adapter_regression',
            retryable: false
          }
        }
      },
      verifyPolicy('present')
    );

    expect(result).toEqual([
      { bead_id: 'UI-1', external: false, repairable: true }
    ]);
  });

  test.each([
    'deploy_config_invalid',
    'deploy_missing_for_self',
    'deploy_not_detached_for_self',
    'deploy_verify_missing',
    'deploy_failed',
    'managed_pointer_escape'
  ])('marks %s as unified cleanup resolution evidence', (reason) => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        merged_sha: 'c'.repeat(40)
      }
    });

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [{ bead_id: 'UI-1' }],
        attempts: {},
        cleanup_failed: { 'UI-1': { step: 'deploy', reason } }
      },
      verifyPolicy('present')
    );

    expect(result).toEqual([
      { bead_id: 'UI-1', external: false, repairable: true }
    ]);
  });

  test('seeds an already-merged root with its observed landed SHA', () => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        merged_sha: 'c'.repeat(40)
      }
    });

    const result = completionIntentSeed(
      WS,
      {
        attempts: {
          att: {
            bead_id: 'UI-1',
            target_base: 'main',
            base_oid: 'b'.repeat(40)
          }
        }
      },
      'UI-1'
    );

    expect(result?.subject).toMatchObject({
      head_sha: 'a'.repeat(40),
      merged_sha: 'c'.repeat(40)
    });
  });

  test('returns the exact source attempt used for the pinned base', () => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main'
      }
    });

    const result = completionIntentSeed(
      WS,
      {
        attempts: {
          'attempt-older': {
            attempt_id: 'attempt-older',
            bead_id: 'UI-1',
            target_base: 'main',
            base_oid: 'b'.repeat(40)
          },
          'attempt-source': {
            attempt_id: 'attempt-source',
            bead_id: 'UI-1',
            target_base: 'release',
            base_oid: 'c'.repeat(40)
          }
        }
      },
      'UI-1'
    );

    expect(result).toMatchObject({
      source_attempt_id: 'attempt-source',
      target_base: 'release',
      subject: { base_sha: 'c'.repeat(40) }
    });
  });

  test('refuses to seed a merged root without an authoritative merge SHA', () => {
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: 'UI-1',
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        merged_sha: null
      }
    });

    const result = completionIntentSeed(
      WS,
      {
        attempts: {
          att: {
            bead_id: 'UI-1',
            target_base: 'main',
            base_oid: 'b'.repeat(40)
          }
        }
      },
      'UI-1'
    );

    expect(result).toBe(null);
  });
});

describe('worker/merge-candidates — a placed issue a session delivered (UI-o4po)', () => {
  const BEAD = 'UI-placed';
  const PR_URL = 'https://github.com/o/r/pull/920';
  /** @type {string} */
  let state_dir;

  /**
   * The queue after the poller moved a placed issue into PR wait.
   *
   * @param {string} lane
   * @param {Record<string, unknown>} [attempt] - The run the issue already had.
   */
  function placedQueue(lane, attempt) {
    const store = createQueueStore({
      filePathFor: () => path.join(state_dir, 'queue.json')
    });
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: BEAD,
      lane
    });
    if (attempt) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: /** @type {any} */ ({
          attempt_id: 'run-1',
          bead_id: BEAD,
          status: 'failed',
          ...attempt
        })
      });
    }
    store.reconcileExternalPrWait(WS, {
      bead_id: BEAD,
      pr_url: PR_URL,
      head_ref: BEAD
    });
    return store.snapshot(WS);
  }

  beforeEach(() => {
    state_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-mc-'));
    getWorkerRuntime().prObservations.record(WS, BEAD, {
      pr: {
        number: 920,
        url: PR_URL,
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: BEAD,
        head_sha: 'a'.repeat(40),
        base_ref: 'main'
      },
      session_base_sha: 'b'.repeat(40)
    });
  });

  afterEach(() => {
    removeTempDir(state_dir);
  });

  test.each(['s1', 'parallel'])(
    'seeds a row moved from lane %s with the base the session PR was read at',
    (lane) => {
      const queue = placedQueue(lane);

      const seed = completionIntentSeed(WS, queue, BEAD);

      expect(seed).toEqual({
        source_attempt_id: null,
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id: BEAD,
          pr_url: PR_URL,
          head_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      });
    }
  );

  test('takes the row again once a person merged its PR on GitHub', () => {
    const queue = {
      ...placedQueue('s1'),
      completion_intents: { [BEAD]: { session_pr: true } }
    };
    getWorkerRuntime().prObservations.record(WS, BEAD, {
      pr: {
        number: 920,
        url: PR_URL,
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        merge_state_status: 'UNKNOWN',
        head_ref: BEAD,
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        merged_sha: 'c'.repeat(40)
      },
      session_base_sha: 'b'.repeat(40)
    });

    const result = mergeQueueCandidates(WS, queue, verifyPolicy('present'));

    expect(result.map((row) => row.bead_id)).toEqual([BEAD]);
  });

  test('seeds the row after a conflict session a person started on its PR', () => {
    const queue = placedQueue('s1', {
      conflict_resolution: true,
      external_conflict: true,
      target_base: 'main',
      base_oid: null
    });

    const seed = completionIntentSeed(WS, queue, BEAD);

    expect(seed).toMatchObject({
      source_attempt_id: null,
      subject: { base_sha: 'b'.repeat(40) }
    });
  });

  test('leaves a row whose own run recorded no base without a seed', () => {
    const queue = placedQueue('s1', {});

    const seed = completionIntentSeed(WS, queue, BEAD);

    expect(seed).toBe(null);
  });
});

describe('worker/merge-candidates — 보관 행 제외 (UI-sd12 §3.3)', () => {
  /**
   * Record one eligible observation of the given kind.
   *
   * @param {string} bead_id
   * @param {'green'|'conflict'|'repairable'} kind
   */
  function observe(bead_id, kind) {
    const runtime = getWorkerRuntime();
    const conflict = kind === 'conflict';
    runtime.prObservations.record(WS, bead_id, {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: conflict ? 'CONFLICTING' : 'MERGEABLE',
        merge_state_status: conflict ? 'DIRTY' : 'CLEAN',
        head_ref: bead_id,
        head_sha: 'a'.repeat(40),
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha: 'a'.repeat(40) },
      merge_decision: NOTHING_PENDING
    });
    if (!conflict) {
      runtime.prObservations.recordVerify(WS, bead_id, {
        effective_base_sha: 'b'.repeat(40),
        head_sha: 'a'.repeat(40),
        ok: kind === 'green',
        reason: kind === 'green' ? 'ok' : 'script_failed',
        at: 1
      });
    }
  }

  test.each(
    /** @type {Array<'green'|'conflict'|'repairable'>} */ ([
      'green',
      'conflict',
      'repairable'
    ])
  )('leaves a shelved %s row out of the candidates', (kind) => {
    observe(`UI-open-${kind}`, kind);
    observe(`UI-shelf-${kind}`, kind);

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [
          { bead_id: `UI-open-${kind}` },
          { bead_id: `UI-shelf-${kind}` }
        ],
        attempts: {},
        cleanup_failed: {},
        merge_shelved: { [`UI-shelf-${kind}`]: { at: 1 } }
      },
      verifyPolicy('present')
    );

    expect(result.map((row) => row.bead_id)).toEqual([`UI-open-${kind}`]);
  });

  test('leaves a shelved green external row out of the candidates (UI-8d8y)', () => {
    observe('UI-ext-open', 'green');
    observe('UI-ext-shelf', 'green');

    const result = mergeQueueCandidates(
      WS,
      {
        pr_wait: [
          { bead_id: 'UI-ext-open', external: true },
          { bead_id: 'UI-ext-shelf', external: true }
        ],
        attempts: {},
        cleanup_failed: {},
        merge_shelved: { 'UI-ext-shelf': { at: 1 } }
      },
      verifyPolicy('present')
    );

    expect(result).toEqual([{ bead_id: 'UI-ext-open', external: true }]);
  });
});

describe('worker/merge-candidates — draft PRs (UI-yvny §1)', () => {
  test.each([
    {
      name: 'clean',
      mergeable: 'MERGEABLE',
      merge_state_status: 'CLEAN',
      state: 'current'
    },
    {
      name: 'conflicting',
      mergeable: 'CONFLICTING',
      merge_state_status: 'DIRTY',
      state: 'current'
    },
    {
      name: 'unreviewed',
      mergeable: 'MERGEABLE',
      merge_state_status: 'CLEAN',
      state: 'missing'
    }
  ])('leaves a $name draft out of the candidates', (input) => {
    const head_sha = 'a'.repeat(40);
    for (const bead_id of ['UI-draft', 'UI-ready']) {
      getWorkerRuntime().prObservations.record(WS, bead_id, {
        pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          mergeable: input.mergeable,
          merge_state_status: input.merge_state_status,
          head_ref: bead_id,
          head_sha,
          base_ref: 'main',
          is_draft: bead_id === 'UI-draft'
        },
        review_receipt: {
          state: /** @type {import('./merge-gate.js').CurrentState} */ (
            input.state
          ),
          head_sha
        },
        merge_decision: NOTHING_PENDING
      });
    }

    const candidates = mergeQueueCandidates(
      WS,
      { pr_wait: [{ bead_id: 'UI-draft' }, { bead_id: 'UI-ready' }] },
      verifyPolicy('absent'),
      { include_review_holds: true }
    );

    expect(candidates.map((row) => row.bead_id)).toEqual(['UI-ready']);
  });
});

describe('worker/merge-candidates — the merge decision of the user (UI-yvny §3)', () => {
  const CASES = [
    {
      name: 'clean',
      mergeable: 'MERGEABLE',
      merge_state_status: 'CLEAN',
      state: 'current'
    },
    {
      name: 'conflicting',
      mergeable: 'CONFLICTING',
      merge_state_status: 'DIRTY',
      state: 'current'
    },
    {
      name: 'unreviewed',
      mergeable: 'MERGEABLE',
      merge_state_status: 'CLEAN',
      state: 'missing'
    }
  ];

  /**
   * The candidates of one open PR beside another nothing holds back.
   *
   * @param {typeof CASES[number]} input
   * @param {import('./merge-gate.js').MergeDecision} [merge_decision] - The
   * judgment of the first PR's observation; none when its issue was not read.
   */
  function candidatesWith(input, merge_decision) {
    const head_sha = 'a'.repeat(40);
    for (const bead_id of ['UI-asked', 'UI-ready']) {
      getWorkerRuntime().prObservations.record(WS, bead_id, {
        pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          mergeable: input.mergeable,
          merge_state_status: input.merge_state_status,
          head_ref: bead_id,
          head_sha,
          base_ref: 'main',
          is_draft: false
        },
        review_receipt: {
          state: /** @type {import('./merge-gate.js').CurrentState} */ (
            input.state
          ),
          head_sha
        },
        merge_decision:
          bead_id === 'UI-ready' ? NOTHING_PENDING : merge_decision
      });
    }
    return mergeQueueCandidates(
      WS,
      { pr_wait: [{ bead_id: 'UI-asked' }, { bead_id: 'UI-ready' }] },
      verifyPolicy('absent'),
      { include_review_holds: true }
    ).map((row) => row.bead_id);
  }

  test.each(CASES)(
    'leaves a $name PR out while the user decides its merge',
    (input) => {
      const candidates = candidatesWith(input, {
        pending: true,
        reason: null
      });

      expect(candidates).toEqual(['UI-ready']);
    }
  );

  test.each(CASES)(
    'takes no $name PR from an observation without the judgment',
    (input) => {
      const candidates = candidatesWith(input);

      expect(candidates).toEqual(['UI-ready']);
    }
  );
});
