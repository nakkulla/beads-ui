import { expect, test, vi } from 'vitest';
import { publishComparison } from '../../test/shared-comparison.js';
import { publish, sharedFixture } from '../../test/shared-group.js';
import { completionReviewWaitReason } from './completion-wait-reason.js';
import { evaluateMergeGate, reviewReceiptState } from './merge-gate.js';
import { createMergeQueue } from './merge-queue.js';
import { createPrActions } from './pr-actions.js';
import { createPrObservationStore } from './pr-observations.js';
import { createQueueStore } from './queue-store.js';
import { createReviewSession } from './review-session.js';
import { resolveSharedSpec } from './shared-spec.js';

test('holds an unreadable shared source separately from a missing issue review', async () => {
  const sha = 'a'.repeat(40);
  const issue = {
    spec_id: 'docs/example.md',
    metadata: {
      route: 'spec_backed',
      shared_spec: { version: 1 },
      impl_review: 'codex@' + sha,
      spec_review: 'codex@' + sha
    }
  };

  const state = await reviewReceiptState(issue, sha);
  const verdict = evaluateMergeGate(
    /** @type {any} */ ({
      pr: {
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_sha: sha
      }
    }),
    {
      review_receipt_state: state,
      verify_receipt_state: { declaration_state: 'absent', receipt: null }
    }
  );

  expect(verdict.reason).toBe('shared_spec_unavailable');
  expect(
    completionReviewWaitReason({
      phase: 'waiting_metadata',
      auto_resolution: { class: 'metadata_watch', last_error: verdict.reason }
    })
  ).toBe(verdict.reason);
});

test('rechecks the approved source on an unchanged PR after an unrelated then relevant publication', async () => {
  const f = sharedFixture();
  const issue = f.rows[f.ids[0]];
  const head = 'a'.repeat(40);
  issue.metadata.impl_review = 'codex@' + head;
  const review = () =>
    reviewReceiptState(issue, head, undefined, f.owner, (root, row) =>
      resolveSharedSpec(root, row, false, f.options)
    );

  expect(await review()).toBe('current');
  const unrelated = publish(
    f.source,
    f.spec.replace('"name":"client"', '"title":"other","name":"client"'),
    f.sha
  );
  expect(await review()).toBe('current');
  publish(f.source, f.spec.replace('Header', 'Changed'), unrelated);

  expect(await review()).toBe('shared_spec_changed');
}, 15000);

test('requires renewed verification for the registered revision and exact implementation receipt', async () => {
  const f = sharedFixture();
  const issue = f.rows[f.ids[0]];
  const head = 'a'.repeat(40);
  issue.metadata.impl_review = 'codex@' + head;
  f.members.provider.renew = true;
  const review = () =>
    reviewReceiptState(issue, head, undefined, f.owner, (root, row) =>
      resolveSharedSpec(root, row, false, f.options)
    );

  expect(await review()).toBe('stale');
  issue.metadata.shared_result = {
    revision: f.revision,
    review: issue.metadata.impl_review,
    verify: 'test',
    verified: true
  };

  expect(await review()).toBe('current');
});

test('runs shared self-review once while an independent PR proceeds without spending implementation review', async () => {
  const f = sharedFixture();
  const { owner: workspace, ids } = f;
  const publication = publishComparison(f);
  const issue = f.rows[ids[0]];
  issue.status = 'resolved';
  const store = createQueueStore();
  const head = 'a'.repeat(40);
  for (const bead_id of ids) {
    const attempt_id = 'attempt-' + bead_id;
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: {
        attempt_id,
        bead_id,
        repo: workspace,
        target_base: 'main',
        base_oid: head,
        runner: 'claude'
      }
    });
    store.moveToPrWait(workspace, {
      bead_id,
      attempt_id,
      patch: { status: 'done', finished_at: 1 }
    });
  }
  store.enqueueMergeManual(workspace, {
    expected_revision: store.snapshot(workspace).revision,
    entries: ids.map((bead_id) => ({
      bead_id,
      head_sha: head,
      target_base: 'main'
    }))
  });
  let changed = true;
  const dispatchReviewSession = vi.fn(
    async (/** @type {string} */ root, /** @type {any} */ input) => ({
      ok: root === workspace && input.bead_id === ids[0]
    })
  );
  const reviewSession = createReviewSession({
    workspace,
    store,
    bd: { readIssue: async () => issue },
    scheduler: { dispatchReviewSession },
    resolveShared: (root, row) => resolveSharedSpec(root, row, true, f.options),
    observeReviewReceipt: async () => ({
      ok: true,
      state: 'current',
      head_sha: head,
      head_ref: ids[0]
    }),
    kick: /** @returns {Promise<void>} */ async () => {
      await queue.kick();
    }
  });
  const landed = /** @type {string[]} */ ([]);
  const queue = createMergeQueue({
    workspace,
    store,
    headSha: () => head,
    reviewSession,
    observePr: async () => ({ state: 'OPEN' }),
    merge: async (bead_id) => {
      if (bead_id === ids[0] && changed) {
        return {
          ok: false,
          action: 'refused',
          reason: 'shared_spec_changed',
          head_sha: head
        };
      }
      landed.push(bead_id);
      store.moveToDone(workspace, { bead_id });
      return { ok: true, action: 'merged', reason: null };
    }
  });

  await queue.kick();
  expect(landed).toEqual([ids[1]]);
  await queue.kick();
  expect(dispatchReviewSession).toHaveBeenCalledOnce();
  expect(
    store.snapshot(workspace).merge_queue[0].review_dispatch
  ).toBeUndefined();
  expect(store.snapshot(workspace).merge_queue[0]).toMatchObject({
    authority: { source: 'manual' },
    hold: { reason: 'shared_spec_changed' }
  });
  publication.record('provider');
  changed = false;
  await reviewSession.complete({
    attempt_id: dispatchReviewSession.mock.calls[0][1].attempt_id,
    bead_id: ids[0],
    session_ok: true
  });

  expect(landed).toEqual([ids[1], ids[0]]);
  queue.stop();
});

test.each(['manual', 'automatic'])(
  'rechecks a %s merge after a second publication invalidates the comparison during verification',
  async (source) => {
    const f = sharedFixture();
    const change = publishComparison(f);
    change.record('provider');
    const workspace = f.owner;
    const bead_id = f.ids[0];
    const head_sha = 'a'.repeat(40);
    const base_oid = f.members.provider.base_sha;
    const pr = {
      number: 21,
      url: 'https://github.com/example/a/pull/21',
      state: 'OPEN',
      mergeable: 'MERGEABLE',
      merge_state_status: 'CLEAN',
      head_ref: bead_id,
      base_ref: 'main',
      head_sha
    };
    const issue = f.rows[bead_id];
    issue.metadata.impl_review = 'codex@' + head_sha;
    issue.metadata.pr_url = pr.url;
    issue.status = 'resolved';
    const store = createQueueStore();
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: {
        attempt_id: 'attempt',
        bead_id,
        repo: workspace,
        target_base: 'main',
        base_oid,
        runner: 'claude'
      }
    });
    store.updateAttempt(workspace, {
      attempt_id: 'attempt',
      patch: {
        verify_result: /** @type {any} */ ({
          ok: true,
          pr_url: pr.url,
          pr_number: pr.number
        })
      }
    });
    store.moveToPrWait(workspace, {
      bead_id,
      attempt_id: 'attempt',
      patch: { status: 'done', finished_at: 1 }
    });
    const entry = {
      expected_revision: store.snapshot(workspace).revision,
      entries: [{ bead_id, head_sha, target_base: 'main' }]
    };
    if (source === 'manual') {
      store.enqueueMergeManual(workspace, entry);
    } else {
      store.enqueueMerge(workspace, entry);
    }
    const mergeSquash = vi.fn(async () => ({
      state: 'error',
      reason: 'unexpected'
    }));
    /** @type {ReturnType<typeof publishComparison>|undefined} */
    let second;
    const waitForTerminal = vi.fn(async () => {
      second ||= publishComparison(f, { parent: change.tip, title: 'Next' });
      return {
        state: 'succeeded',
        ok: true,
        head_sha,
        effective_base_sha: base_oid,
        candidate_tree_sha: base_oid,
        script_object_type: 'blob',
        script_mode: '100755',
        script_blob_sha: base_oid
      };
    });
    const actions = createPrActions(
      /** @type {any} */ ({
        workspace,
        repo: workspace,
        store,
        observations: createPrObservationStore(),
        worktree: {},
        scheduler: {},
        bd: { readIssue: async () => issue },
        gh: { prDetail: async () => ({ state: 'ok', data: pr }), mergeSquash },
        resolveBase: async () => ({ ok: true, base: 'main', base_oid }),
        resolveShared: (/** @type {string} */ root, /** @type {any} */ row) =>
          resolveSharedSpec(root, row, false, f.options),
        repoOperations: {
          hasConfig: async () => ({ ok: true, verify_script_path: 'check' }),
          ensureVerify: async () => ({ ok: true, operation_id: 'verify' }),
          waitForTerminal
        }
      })
    );

    const verdict = await actions.merge(bead_id);

    expect(verdict).toMatchObject({
      action: 'refused',
      reason: 'shared_spec_changed'
    });
    expect(waitForTerminal).toHaveBeenCalledOnce();
    expect(mergeSquash).not.toHaveBeenCalled();
    second?.record('provider');
    await actions.merge(bead_id);
    expect(mergeSquash).toHaveBeenCalledExactlyOnceWith(
      workspace,
      pr.number,
      head_sha
    );
  },
  15000
);
