import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest,
  enqueueWorkerManualMerge
} from './attach.js';
import { __resetWorkerRuntimeForTest, getWorkerRuntime } from './runtime.js';

/** @type {string} */
let tmp_state;
const WS = '/tmp/example-workspace/manual-merge';
const HEAD = 'a'.repeat(40);

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-manual-merge-'));
  process.env.XDG_STATE_HOME = tmp_state;
  __resetWorkerRuntimeForTest();
  __resetWorkerAttachmentsForTest();
});

afterEach(() => {
  __resetWorkerAttachmentsForTest();
  __resetWorkerRuntimeForTest();
  delete process.env.XDG_STATE_HOME;
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

function seedLane() {
  const store = getWorkerRuntime().queueStore;
  store.appendAttempt(WS, {
    expected_revision: 0,
    attempt: { attempt_id: 'att-UI-1', bead_id: 'UI-1' }
  });
  store.moveToPrWait(WS, {
    bead_id: 'UI-1',
    attempt_id: 'att-UI-1',
    patch: { status: 'done', finished_at: 1 }
  });
  return store;
}

/**
 * @param {any} probe
 */
function registerAttachment(probe) {
  __registerWorkerAttachmentForTest(
    WS,
    /** @type {any} */ ({
      prActions: {
        probeMergeability: async () => probe
      }
    })
  );
}

describe('worker/attach — enqueueWorkerManualMerge (UI-58w8 §1)', () => {
  test('records a manual authority from the click-time authoritative probe', async () => {
    const store = seedLane();
    registerAttachment({
      ok: false,
      kind: 'blocked',
      reason: 'review_receipt_stale',
      head_sha: HEAD,
      base_ref: 'main',
      external: false
    });

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).merge_queue[0].authority).toMatchObject({
      source: 'manual',
      requested_head_sha: HEAD,
      target_base: 'main'
    });
  });

  test('applies when the revision advances during the probe', async () => {
    const store = seedLane();
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        prActions: {
          probeMergeability: async () => {
            const bumped = store.setSlots(WS, {
              expected_revision: store.snapshot(WS).revision,
              slots: 3
            });
            expect(bumped.ok).toBe(true);
            return {
              ok: false,
              kind: 'blocked',
              reason: 'verify_pending',
              head_sha: HEAD,
              base_ref: 'main',
              external: false
            };
          }
        }
      })
    );

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).merge_queue[0].bead_id).toBe('UI-1');
  });

  test('conflicts on a click-time revision that is already stale', async () => {
    const store = seedLane();
    let probed = false;
    registerAttachment({
      ok: false,
      kind: 'blocked',
      reason: 'verify_pending',
      head_sha: HEAD,
      base_ref: 'main',
      external: false
    });
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        prActions: {
          probeMergeability: async () => {
            probed = true;
            return null;
          }
        }
      })
    );

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision - 1
    });

    expect(result).toMatchObject({ ok: false, conflict: true });
    expect(probed).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('refuses a draft PR and keeps its shelf (UI-yvny §2)', async () => {
    const store = seedLane();
    store.setMergeShelved(WS, {
      bead_id: 'UI-1',
      on: true,
      expected_revision: store.snapshot(WS).revision
    });
    registerAttachment({
      ok: false,
      kind: 'blocked',
      reason: 'pr_draft',
      head_sha: HEAD,
      base_ref: 'main',
      external: false
    });
    const before = store.snapshot(WS);

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: before.revision
    });

    expect(result).toMatchObject({ ok: false, reason: 'pr_draft' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('makes no queue effect when the PR identity is unreadable', async () => {
    const store = seedLane();
    registerAttachment({
      ok: false,
      kind: 'blocked',
      reason: 'pr_ref_unknown',
      head_sha: null,
      base_ref: null,
      external: false
    });

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('fails closed without an attachment to observe through', async () => {
    const store = seedLane();

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('worker/attach — enqueueWorkerManualMerge GitHub refusal (UI-aui8 §3.10)', () => {
  const UNREACHABLE_PROBE = {
    ok: false,
    kind: 'blocked',
    reason: 'github_unreachable',
    failure_class: 'network',
    wait_point: 'gate_read',
    head_sha: null,
    base_ref: null,
    external: false
  };

  test('refuses a click GitHub could not answer with the connection wait', async () => {
    const store = seedLane();
    registerAttachment(UNREACHABLE_PROBE);

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read'
    });
  });

  test('queues nothing while GitHub is unreachable', async () => {
    const store = seedLane();
    registerAttachment(UNREACHABLE_PROBE);

    await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('refuses a permanent GitHub failure with its class', async () => {
    const store = seedLane();
    registerAttachment({
      ok: false,
      kind: 'blocked',
      reason: 'gh_failed:auth',
      failure_class: 'auth',
      head_unread: true,
      head_sha: null,
      base_ref: null,
      external: false
    });

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'gh_failed:auth',
      failure_class: 'auth'
    });
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('refuses a permanent GitHub failure on a read identity with its class', async () => {
    const store = seedLane();
    registerAttachment({
      ok: false,
      kind: 'blocked',
      reason: 'gh_failed:auth',
      failure_class: 'auth',
      head_sha: HEAD,
      base_ref: 'main',
      external: false
    });

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'gh_failed:auth',
      failure_class: 'auth'
    });
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('keeps the identity refusal for a probe GitHub did not decide', async () => {
    const store = seedLane();
    registerAttachment({
      ok: false,
      kind: 'blocked',
      reason: 'pr_ref_unknown',
      head_sha: null,
      base_ref: null,
      external: false
    });

    const result = await enqueueWorkerManualMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'pr_identity_unreadable'
    });
    expect(result).not.toHaveProperty('failure_class');
  });
});
