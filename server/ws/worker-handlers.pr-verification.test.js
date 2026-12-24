import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest
} from '../worker/attach.js';
import {
  __resetRepoOpsDisplayForTest,
  recordRepoOpsDisplay
} from '../worker/repo-ops-display.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { decorateQueue } from './worker-handlers.js';

const WS = '/tmp/example-workspace/pr-verification-projection';
const FOREIGN_REPO = '/tmp/example-workspace/foreign-pr-target';
const BEAD = 'UI-1';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const NEW_BASE = 'c'.repeat(40);
const URL = 'https://github.com/o/r/pull/7';
const FOREIGN_URL = 'https://github.com/o/target/pull/7';

/** @param {string} base_sha */
function publishBase(base_sha) {
  recordRepoOpsDisplay(WS, {
    status: 'resolved',
    source_path: 'repo-ops/config.toml',
    base_ref: 'main',
    base_sha,
    verify: { script: 'repo-ops/script/verify', timeout_ms: 300_000 },
    deploy: null,
    error_code: null
  });
}

/**
 * @param {object} [input]
 * @param {string} [input.url]
 * @param {boolean} [input.foreign]
 * @param {string} [input.base_sha]
 * @param {string} [input.target_base]
 */
function observe({
  url = URL,
  foreign = false,
  base_sha = BASE,
  target_base = 'main'
} = {}) {
  const { prObservations } = getWorkerRuntime();
  prObservations.record(WS, BEAD, {
    pr: {
      number: 7,
      url,
      state: 'OPEN',
      merge_state_status: 'CLEAN',
      mergeable: 'MERGEABLE',
      head_ref: BEAD,
      head_sha: HEAD,
      base_ref: target_base
    },
    verification_base_sha: base_sha,
    ...(foreign
      ? {
          foreign: {
            repo_name: 'target',
            slug: 'o/target',
            path: FOREIGN_REPO,
            base: target_base,
            base_sha,
            verify_declared: true,
            handoff: null
          }
        }
      : {})
  });
}

/**
 * @param {object} [input]
 * @param {string} [input.repo_id]
 * @param {string} [input.url]
 * @param {string} [input.base_sha]
 * @param {string} [input.target_base]
 * @param {string} [input.reason]
 * @param {number} [input.at]
 */
function operation({
  repo_id = WS,
  url = URL,
  base_sha = BASE,
  target_base = 'main',
  reason = 'initial',
  at = 10
} = {}) {
  return {
    schema: 1,
    kind: 'verify',
    state: 'running',
    repo_id,
    target_base,
    target_sha: HEAD,
    effective_base_sha: base_sha,
    pr_verifications: {
      [BEAD]: {
        pr_number: 7,
        pr_url: url,
        head_sha: HEAD,
        at,
        reason,
        base_changed: reason === 'base_changed'
      }
    }
  };
}

/**
 * @param {Record<string, any>} repo_operations
 * @param {string} [pr_url]
 */
function current(repo_operations, pr_url = URL) {
  const out = /** @type {any} */ (
    decorateQueue(WS, {
      revision: 1,
      queue: [],
      pr_wait: [{ bead_id: BEAD, pr_url }],
      done: [],
      attempts: {},
      repo_operations
    })
  );
  return out.pr_activity[BEAD]?.verification;
}

describe('decorateQueue current PR verification', () => {
  beforeEach(() => {
    __registerWorkerAttachmentForTest(WS, /** @type {any} */ ({ repo: WS }));
    publishBase(BASE);
  });

  afterEach(() => {
    getWorkerRuntime().prObservations.prune(WS, []);
    __resetRepoOpsDisplayForTest();
    __resetWorkerAttachmentsForTest();
  });

  test.each(['initial', 'head_changed', 'base_changed', 'retry'])(
    'publishes the coordinator-bound %s run of an ordinary PR',
    (reason) => {
      observe();

      const projected = current({ selected: operation({ reason }) });

      expect(projected).toEqual({
        operation_id: 'selected',
        pr_number: 7,
        head_sha: HEAD,
        repo_id: WS,
        target_base: 'main',
        base_sha: BASE,
        reason,
        base_changed: reason === 'base_changed'
      });
    }
  );

  test('uses the linked foreign repository and branch instead of workspace policy', () => {
    observe({
      url: FOREIGN_URL,
      foreign: true,
      base_sha: NEW_BASE,
      target_base: 'release'
    });
    const common = {
      url: FOREIGN_URL,
      base_sha: NEW_BASE,
      target_base: 'release'
    };

    const projected = current(
      {
        wrong_repo: operation({ ...common, at: 20 }),
        target: operation({ ...common, repo_id: FOREIGN_REPO })
      },
      FOREIGN_URL
    );

    expect(projected).toMatchObject({
      operation_id: 'target',
      repo_id: FOREIGN_REPO,
      target_base: 'release',
      base_sha: NEW_BASE
    });
  });

  test('drops old progress when the target changes and keeps a newer run after an old one ends', () => {
    observe();
    const older = operation();
    const before = current({ older });
    publishBase(NEW_BASE);
    const retargeted = current({ older });
    const newer = operation({
      base_sha: NEW_BASE,
      reason: 'base_changed',
      at: 20
    });
    getWorkerRuntime().prObservations.recordVerify(WS, BEAD, {
      head_sha: HEAD,
      operation_id: 'older',
      effective_base_sha: BASE,
      ok: false,
      reason: 'script_failed',
      at: 30
    });

    const projected = current({
      older: { ...older, state: 'failed', superseded_by: 'newer' },
      superseded: {
        ...operation({ base_sha: NEW_BASE, at: 30 }),
        superseded_by: 'newer'
      },
      newer
    });

    expect([before?.operation_id, retargeted, projected?.operation_id]).toEqual(
      ['older', undefined, 'newer']
    );
  });

  test('can recover the current operation when the PR is read again', () => {
    observe();
    const ledger = { running: operation({ reason: 'retry' }) };
    getWorkerRuntime().prObservations.prune(WS, []);
    const unread = current(ledger);

    observe();
    const recovered = current(ledger);

    expect([unread, recovered?.operation_id, recovered?.reason]).toEqual([
      undefined,
      'running',
      'retry'
    ]);
  });

  test('does not show execution for a reused success', () => {
    observe();
    getWorkerRuntime().prObservations.recordVerify(WS, BEAD, {
      head_sha: HEAD,
      operation_id: 'cached',
      effective_base_sha: BASE,
      ok: true,
      reason: 'ok',
      at: 40
    });

    const projected = current({
      cached: { ...operation({ at: 20 }), state: 'succeeded' }
    });

    expect(projected).toBeUndefined();
  });

  test('drops work from a previous PR URL on the same row', () => {
    observe();

    const projected = current({ previous: operation() }, FOREIGN_URL);

    expect(projected).toBeUndefined();
  });
});

describe('decorateQueue of a PR whose merge the user decides (UI-yvny §3)', () => {
  const SHELF = {
    merge_shelved: { [BEAD]: { at: 1, source: 'merge_decision' } }
  };

  afterEach(() => {
    getWorkerRuntime().prObservations.prune(WS, []);
  });

  /** An observation of the open PR of a marked issue. */
  function observeMarked() {
    getWorkerRuntime().prObservations.record(WS, BEAD, {
      pr: {
        number: 7,
        url: URL,
        state: 'OPEN',
        merge_state_status: 'CLEAN',
        mergeable: 'MERGEABLE',
        head_ref: BEAD,
        head_sha: HEAD,
        base_ref: 'main',
        is_draft: true
      },
      merge_decision: { pending: true, reason: '배포 확인' }
    });
  }

  /**
   * @param {string} request_id
   * @param {number} at
   * @param {Record<string, unknown>} fields
   */
  const mergeRequest = (request_id, at, fields) => ({
    [request_id]: {
      request_id,
      target: { kind: 'pr_wait', bead_id: BEAD },
      bead_id: BEAD,
      action: 'merge',
      pin: { pr_number: 7, head_sha: HEAD },
      at,
      state: 'done',
      failure: null,
      ...fields
    }
  });
  const FAILED = mergeRequest('first', 1, {
    outcome: 'failed',
    failure: { step: 'merge:pr', reason: 'merge_failed:protected_branch' }
  });

  /**
   * @param {Record<string, unknown>} queue
   * @returns {any}
   */
  const projected = (queue) =>
    /** @type {any} */ (
      decorateQueue(WS, {
        revision: 1,
        queue: [],
        pr_wait: [{ bead_id: BEAD, pr_url: URL }],
        done: [],
        attempts: {},
        ...queue
      })
    ).pr_observations[BEAD];

  test('carries the reason and why the last merge did not happen', () => {
    observeMarked();

    const row = projected({ ...SHELF, force_requests: FAILED });

    expect(row.merge_decision).toEqual({
      reason: '배포 확인',
      last_failure: 'merge_failed:protected_branch'
    });
    expect(row.pr.is_draft).toBe(true);
  });

  test('forgets a failure once a later merge was asked for', () => {
    observeMarked();

    const row = projected({
      ...SHELF,
      force_requests: {
        ...FAILED,
        ...mergeRequest('second', 2, { outcome: 'started' })
      }
    });

    expect(row.merge_decision.last_failure).toBeNull();
  });

  test('shows the wait from the shelf before the PR is observed', () => {
    const row = projected(SHELF);

    expect(row.merge_decision).toEqual({ reason: null, last_failure: null });
  });

  test('shows the wait of a PR whose shelf could not be written', () => {
    observeMarked();

    const row = projected({ merge_shelved: {} });

    expect(row.merge_decision).toMatchObject({ reason: '배포 확인' });
  });

  test.each([
    {
      name: 'a person shelved',
      queue: { merge_shelved: { [BEAD]: { at: 1 } } }
    },
    {
      name: 'a person is merging',
      queue: {
        merge_queue: [
          {
            bead_id: BEAD,
            authority: {
              source: 'manual',
              id: 'authority',
              direct: { bead_id: BEAD, pr_url: URL }
            }
          }
        ]
      }
    }
  ])('shows no wait of a PR $name', ({ queue }) => {
    observeMarked();
    const waiting = projected({});

    const row = projected(queue);

    expect(waiting.merge_decision).toBeDefined();
    expect(row.merge_decision).toBeUndefined();
  });

  test('shows a released PR as an ordinary one before its next observation', () => {
    observeMarked();

    const row = projected({
      merge_released: { [BEAD]: { pr_url: URL, at: 1 } }
    });

    expect(row.merge_decision).toBeUndefined();
    expect(row.gate.reason).toBe('pr_draft');
  });
});
