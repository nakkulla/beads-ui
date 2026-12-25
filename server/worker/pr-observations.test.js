import { describe, expect, test } from 'vitest';
import { createPrObservationStore } from './pr-observations.js';

const SHA = 'a'.repeat(40);

/**
 * @param {Partial<import('./gh.js').PrDetail>} [pr]
 * @returns {import('./gh.js').PrDetail}
 */
function prOf(pr = {}) {
  return {
    number: 304,
    url: 'https://github.com/o/r/pull/304',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    merge_state_status: 'CLEAN',
    head_ref: 'UI-1',
    base_ref: 'main',
    head_sha: SHA,
    ...pr
  };
}

describe('worker/pr-observations', () => {
  test('keeps a confirmed PR when an older failed GitHub read returns', () => {
    const store = createPrObservationStore();
    const older = store.beginPrRead();
    const latest = prOf();
    store.beginPrRead()(latest);
    store.record('/ws', 'UI-1', { pr: latest });

    store.record('/ws', 'UI-1', {
      error: 'gh_failed',
      read_order: older.order
    });

    expect(store.snapshot('/ws', true)['UI-1']).toMatchObject({
      pr: latest,
      error: null
    });
  });

  test('keeps the selected result when a previous verification ends later', () => {
    const store = createPrObservationStore();
    const base_sha = 'b'.repeat(40);
    const receipt = {
      head_sha: SHA,
      effective_base_sha: base_sha,
      operation_id: 'selected',
      ok: true,
      reason: 'ok',
      at: 1
    };
    store.record('/ws', 'UI-1', {
      pr: prOf(),
      verification_base_sha: base_sha
    });
    store.recordVerify('/ws', 'UI-1', receipt, 2);

    store.recordVerify(
      '/ws',
      'UI-1',
      {
        ...receipt,
        operation_id: 'older',
        ok: false,
        reason: 'script_failed',
        at: 2
      },
      1
    );

    expect(store.snapshot('/ws', true)['UI-1'].verify?.operation_id).toBe(
      'selected'
    );
    expect(store.get('/ws', 'UI-1')?.verify?.operation_id).toBe('selected');
  });

  test('keeps the newer head for display and enrollment when an old base lookup finishes late', () => {
    const store = createPrObservationStore();
    const older = prOf();
    const latest = prOf({ head_sha: 'b'.repeat(40) });
    store.beginPrRead()(older);
    store.beginPrRead()(latest);
    store.record('/ws', 'UI-1', {
      pr: latest,
      review_receipt: { head_sha: latest.head_sha, state: 'current' }
    });

    store.record('/ws', 'UI-1', {
      pr: older,
      session_base_sha: 'c'.repeat(40),
      review_receipt: { head_sha: SHA, state: 'missing' }
    });

    expect(store.get('/ws', 'UI-1')?.pr?.head_sha).toBe(latest.head_sha);
    expect(store.snapshot('/ws')['UI-1'].session_base_sha).toBeUndefined();
    const shown = store.snapshot('/ws', true)['UI-1'];
    expect(shown.pr?.head_sha).toBe(latest.head_sha);
    expect(shown.review_action).toBeUndefined();
  });

  test('keeps a confirmed review action through an indeterminate read of the same head', () => {
    const store = createPrObservationStore();
    store.record('/ws', 'UI-1', {
      pr: prOf(),
      review_receipt: { head_sha: SHA, state: 'missing' }
    });

    store.record('/ws', 'UI-1', {
      pr: prOf(),
      review_receipt: { head_sha: SHA, state: 'undetermined' }
    });

    expect(store.snapshot('/ws', true)['UI-1'].review_action).toEqual({
      pr_number: 304,
      head_sha: SHA,
      reason: 'review_receipt_missing'
    });
  });

  test('offers no review action on a draft PR', () => {
    const store = createPrObservationStore();

    store.record('/ws', 'UI-1', {
      pr: prOf({ is_draft: true }),
      review_receipt: { head_sha: SHA, state: 'missing' }
    });

    expect(store.snapshot('/ws', true)['UI-1'].review_action).toBeUndefined();
  });

  test('offers no review action while the merge waits for the user', () => {
    const store = createPrObservationStore();

    store.record('/ws', 'UI-1', {
      pr: prOf(),
      review_receipt: { head_sha: SHA, state: 'missing' },
      merge_decision: { pending: true, reason: null }
    });

    expect(store.snapshot('/ws', true)['UI-1'].review_action).toBeUndefined();
  });

  test('returns null for a bead that was never observed', () => {
    const store = createPrObservationStore();

    expect(store.get('/ws', 'UI-1')).toBe(null);
  });

  test('records an observation with its timestamp', () => {
    const store = createPrObservationStore({ now: () => 7000 });

    const entry = store.record('/ws', 'UI-1', { error: null, pr: prOf() });

    expect(entry).toMatchObject({ bead_id: 'UI-1', observed_at: 7000 });
  });

  test('keeps the local verification across a fresh observation pass', () => {
    const store = createPrObservationStore();
    store.recordVerify('/ws', 'UI-1', {
      head_sha: SHA,
      ok: true,
      reason: 'ok',
      at: 1
    });

    store.record('/ws', 'UI-1', { error: null, pr: prOf() });

    expect(store.get('/ws', 'UI-1')?.verify).toMatchObject({ ok: true });
  });

  test('binds the review state to the observed head', () => {
    const store = createPrObservationStore();

    store.record('/ws', 'UI-1', {
      error: null,
      pr: prOf(),
      review_receipt: { state: 'current', head_sha: SHA }
    });

    expect(store.get('/ws', 'UI-1')?.review_receipt).toEqual({
      state: 'current',
      head_sha: SHA
    });
  });

  test('keeps observations of different workspaces apart', () => {
    const store = createPrObservationStore();

    store.record('/a', 'UI-1', { error: 'gh_failed' });

    expect(store.get('/b', 'UI-1')).toBe(null);
  });

  test('resolves workspace keys so writer and reader share one lane', () => {
    const store = createPrObservationStore();

    store.record('/ws/', 'UI-1', { error: 'gh_failed' });

    expect(store.get('/ws', 'UI-1')?.error).toBe('gh_failed');
  });

  test('prune drops beads that left the lane and keeps the rest', () => {
    const store = createPrObservationStore();
    store.record('/ws', 'UI-1', { error: null, pr: prOf() });
    store.record('/ws', 'UI-2', { error: null, pr: prOf() });

    store.prune('/ws', ['UI-2']);

    expect(store.get('/ws', 'UI-1')).toBe(null);
    expect(store.get('/ws', 'UI-2')).not.toBe(null);
  });

  test('snapshot returns every observation of a workspace by bead id', () => {
    const store = createPrObservationStore();
    store.record('/ws', 'UI-1', { error: null, pr: prOf() });

    expect(Object.keys(store.snapshot('/ws'))).toEqual(['UI-1']);
  });

  test('clear loses everything, the way a server restart does', () => {
    const store = createPrObservationStore();
    store.record('/ws', 'UI-1', { error: null, pr: prOf() });

    store.clear();

    expect(store.get('/ws', 'UI-1')).toBe(null);
  });
});

test('retains an independent implementation review across partial reads of the same PR only', () => {
  const store = createPrObservationStore();
  store.record('/ws', 'UI-1', {
    pr: prOf(),
    implementation_review: 'missing',
    review_receipt: { state: 'shared_spec_changed', head_sha: SHA }
  });

  store.record('/ws', 'UI-1', { pr: prOf() });
  const same = store.snapshot('/ws', true)['UI-1'];
  store.record('/ws', 'UI-1', { pr: prOf({ head_sha: 'b'.repeat(40) }) });

  expect(same.implementation_review).toBe('missing');
  expect(store.snapshot('/ws', true)['UI-1'].implementation_review).not.toBe(
    'missing'
  );
});
