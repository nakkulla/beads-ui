import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createAutoMerge } from './auto-merge.js';
import {
  createCompletionActionDriver,
  createCompletionIntentCoordinator
} from './completion-intent.js';
import { evaluateMergeGate } from './merge-gate.js';
import { createPrPoller } from './pr-poller.js';
import { createQueueStore } from './queue-store.js';
import { getWorkerRuntime } from './runtime.js';

/** @type {string} */
let tmp_state;
const WS = '/tmp/example-workspace/auto-merge';
const HEAD = 'a'.repeat(40);
/** What an observation carries once it read an issue without the mark. */
const NOTHING_PENDING = { pending: false, reason: null };

/**
 * @param {'present'|'absent'|'invalid'} declaration_state
 */
function verifyPolicy(declaration_state) {
  return { declaration_state, base_sha: 'b'.repeat(40) };
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-am-'));
  process.env.XDG_STATE_HOME = tmp_state;
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

/**
 * Park beads in the durable `pr_wait` lane.
 *
 * @param {any} store
 * @param {string[]} bead_ids
 */
function park(store, bead_ids) {
  for (const bead_id of bead_ids) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: `att-${bead_id}`,
        bead_id,
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id,
      attempt_id: `att-${bead_id}`,
      patch: { status: 'done' }
    });
  }
  return store;
}

/**
 * An enroller whose lane and eligibility judgment are injected, so the tests
 * exercise the enrolment step itself rather than the merge gate (which has its
 * own suite).
 *
 * @param {any} store
 * @param {{ eligible?: string[], lane?: string[], heads?: Record<string, string|null>, bases?: Record<string, string|null>, subscribe?: any }} [input]
 */
function enroller(store, input = {}) {
  const notifyChanged = vi.fn();
  const kick = vi.fn(async () => {});
  /** @type {Array<(ws: string) => void>} */
  const listeners = [];
  const auto = createAutoMerge({
    workspace: WS,
    store,
    verifyState: () => verifyPolicy('present'),
    headSha: (bead_id) =>
      input.heads && bead_id in input.heads ? input.heads[bead_id] : HEAD,
    lane: () =>
      (input.lane ?? input.eligible ?? ['UI-1']).map((bead_id) => ({
        bead_id,
        external: false
      })),
    candidates: () =>
      (input.eligible ?? ['UI-1']).map((bead_id) => ({
        bead_id,
        external: false
      })),
    baseRef: (bead_id) =>
      input.bases && bead_id in input.bases ? input.bases[bead_id] : 'main',
    completionSeed: (_workspace, _queue, bead_id) => ({
      source_attempt_id: `att-${bead_id}`,
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id,
        pr_url: `https://github.com/o/r/pull/${bead_id}`,
        head_sha: HEAD,
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    }),
    notifyChanged,
    kick,
    subscribeQueueChanged: (fn) => {
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i >= 0) {
          listeners.splice(i, 1);
        }
      };
    }
  });
  return {
    auto,
    notifyChanged,
    kick,
    emit: () => {
      for (const fn of [...listeners]) {
        fn(WS);
      }
    },
    listeners
  };
}

describe('세션 PR 검증 보류 뒤 수정 커밋', () => {
  const bead_id = 'UI-held-session';
  const pr_url = 'https://github.com/o/r/pull/981';
  const fixed = 'c'.repeat(40);
  const base = 'b'.repeat(40);

  afterEach(() => {
    getWorkerRuntime().externalPrs.clear();
    getWorkerRuntime().prObservations.clear();
  });

  function heldSession() {
    const file = path.join(tmp_state, 'queue.json');
    const pair = { pr_url, head_sha: HEAD };
    const old_base = 'd'.repeat(40);
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...createQueueStore().snapshot(WS),
        auto_merge: true,
        completion_intents: {
          [bead_id]: {
            session_pr: true,
            phase: 'gating',
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id,
              ...pair,
              base_sha: old_base,
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null,
            reverify_uses: [{ ...pair, used_at: 1, line: 'retry' }],
            reverify_results: [{ ...pair, outcome: 'held', at: 2 }]
          }
        },
        verify_repairs: { [pr_url]: { bead_id, count: 2, reservation: null } }
      })
    );
    const { externalPrs, prObservations: observations } = getWorkerRuntime();
    externalPrs.replace(WS, [{ bead_id, pr_url, pr_number: 981 }]);
    const gitRun = vi.fn(async () => ({
      code: 0,
      stdout: `${base}\trefs/heads/main\n`,
      stderr: ''
    }));
    function start() {
      const store = createQueueStore({ filePathFor: () => file });
      const auto = createAutoMerge({
        workspace: WS,
        store,
        verifyState: () => verifyPolicy('present')
      });
      const poller = createPrPoller({
        workspace: WS,
        repo: WS,
        store,
        observations,
        gitRun,
        getSubscriberCount: () => 0,
        external: { refresh: async () => {}, list: () => externalPrs.list(WS) },
        gh: {
          repoSlug: async () => 'o/r',
          prDetail: async () => ({
            state: 'ok',
            data: {
              number: 981,
              url: pr_url,
              state: 'OPEN',
              mergeable: 'MERGEABLE',
              merge_state_status: 'CLEAN',
              head_ref: bead_id,
              head_sha: fixed,
              base_ref: 'main'
            }
          })
        },
        readIssue: async () => ({ metadata: { route: 'quick_fix' } })
      });
      return { store, auto, poller };
    }
    const running = start();
    const held = running.store.holdCompletionIntent(WS, {
      root_bead_id: bead_id,
      hold: {
        class: 'pre_merge_hold',
        cause: 'verify_failure',
        reason: 'script_failed',
        operation_id: 'failed',
        summary: null,
        log_path: null,
        head_sha: HEAD,
        base_sha: old_base,
        at: 2,
        comment_at: null
      }
    });
    expect(held.ok).toBe(true);
    function pass() {
      observations.recordVerify(WS, bead_id, {
        head_sha: fixed,
        effective_base_sha: base,
        ok: true,
        reason: 'ok',
        at: 3
      });
    }
    return {
      ...running,
      before: held.queue,
      start,
      observations,
      gitRun,
      pass
    };
  }

  test('검증 통과 뒤 한 번만 등록하고 재시작해도 기존 요청과 수리 기록을 유지한다', async () => {
    const h = heldSession();
    await h.poller.tick();
    expect(h.auto.enroll().queued).toBe(0);

    h.pass();
    const enrolled = h.auto.enroll();
    await h.poller.tick();
    h.auto.scan();
    h.observations.clear();
    const restarted = h.start();
    await restarted.poller.tick();
    h.pass();
    restarted.auto.scan();

    expect(enrolled.queued).toBe(1);
    const saved = restarted.store.snapshot(WS);
    expect(saved.merge_queue).toMatchObject([
      {
        bead_id,
        authority: {
          source: 'automatic',
          requested_head_sha: fixed,
          target_base: 'main'
        }
      }
    ]);
    expect(saved.completion_intents).toEqual(h.before.completion_intents);
    expect(saved.verify_repairs).toEqual(h.before.verify_repairs);
    expect(h.gitRun).toHaveBeenCalledTimes(2);
  });

  test('대기열에서 검증할 때도 기준이 바뀌면 새 기준을 확인한 뒤 등록한다', async () => {
    const h = heldSession();
    h.gitRun.mockResolvedValueOnce({
      code: 0,
      stdout: `${'e'.repeat(40)}\trefs/heads/main\n`,
      stderr: ''
    });
    await h.poller.tick();
    const pr = h.observations.get(WS, bead_id)?.pr;
    assert(pr);
    h.observations.recordVerifyTarget(WS, bead_id, pr, base, true);

    const invalid = h.auto.enroll();
    await h.poller.tick();
    const recovered = h.auto.enroll();

    expect(invalid.queued).toBe(0);
    expect(recovered.queued).toBe(1);
  });

  test.each([
    { problem: '조회 실패', code: 1, stdout: '' },
    { problem: '다른 브랜치', code: 0, stdout: `${base}\trefs/heads/other\n` },
    {
      problem: '검증과 다른 기준 커밋',
      code: 0,
      stdout: `${'e'.repeat(40)}\trefs/heads/main\n`
    }
  ])(
    '$problem 뒤 기준이 확인된 관측으로 복구한다',
    async ({ code, stdout }) => {
      const h = heldSession();
      h.gitRun.mockResolvedValueOnce({ code, stdout, stderr: '' });

      await h.poller.tick();
      h.pass();
      const invalid = h.auto.enroll();
      await h.poller.tick();
      const recovered = h.auto.enroll();

      expect(invalid.queued).toBe(0);
      expect(recovered.queued).toBe(1);
    }
  );
});

describe('worker/auto-merge — 편입 (UI-yk55 §4.2)', () => {
  test.each([
    { on: false, external: false, foreign: false, queued: 0 },
    { on: true, external: true, foreign: true, queued: 0 },
    { on: true, external: true, foreign: false, queued: 1 }
  ])(
    'enrolls $queued review holds with auto merge $on, external $external and foreign $foreign',
    ({ on, external, foreign, queued }) => {
      const bead_id = 'UI-review-intake';
      const store = external
        ? createQueueStore()
        : park(createQueueStore(), [bead_id]);
      store.toggleAutoMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        on
      });
      getWorkerRuntime().prObservations.record(WS, bead_id, {
        pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: bead_id,
          head_sha: HEAD,
          base_ref: 'main'
        },
        review_receipt: { state: 'missing', head_sha: HEAD },
        merge_decision: NOTHING_PENDING,
        session_base_sha: 'b'.repeat(40),
        foreign: foreign
          ? {
              slug: 'o/r',
              repo_name: 'r',
              base: 'main',
              path: '/foreign',
              handoff: null,
              base_sha: null,
              verify_declared: false
            }
          : null
      });
      const auto = createAutoMerge({
        workspace: WS,
        store,
        lane: () => [{ bead_id, external }],
        verifyState: () => verifyPolicy('absent')
      });

      const result = auto.enroll();

      expect(result.queued).toBe(queued);
    }
  );

  test.each([
    {
      on: true,
      observed_base: 'b'.repeat(40),
      foreign: false,
      queued: 1,
      intent: true
    },
    { on: true, observed_base: null, foreign: false, queued: 0, intent: false },
    {
      on: false,
      observed_base: 'b'.repeat(40),
      foreign: false,
      queued: 1,
      intent: false
    },
    { on: true, observed_base: null, foreign: true, queued: 1, intent: false }
  ])(
    'enrolls a session PR with base $observed_base, auto merge $on and foreign $foreign',
    ({ on, observed_base, foreign, queued, intent }) => {
      const file = path.join(tmp_state, 'queue.json');
      const store = createQueueStore({ filePathFor: () => file });
      store.toggleAutoMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        on
      });
      const bead_id = 'UI-session-intake';
      const pr_url = 'https://github.com/o/r/pull/981';
      getWorkerRuntime().prObservations.record(WS, bead_id, {
        pr: {
          number: 981,
          url: pr_url,
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: bead_id,
          head_sha: HEAD,
          base_ref: 'release'
        },
        foreign: foreign
          ? {
              slug: 'o/r',
              repo_name: 'r',
              base: 'release',
              path: '/foreign',
              handoff: null,
              base_sha: null,
              verify_declared: false
            }
          : null,
        session_base_sha: observed_base
      });
      const lane = () => [{ bead_id, external: true }];
      const auto = createAutoMerge({
        workspace: WS,
        store,
        lane,
        candidates: lane,
        verifyState: () => verifyPolicy('absent')
      });

      const result = auto.enroll();
      const saved = createQueueStore({ filePathFor: () => file }).snapshot(WS);

      expect(result.queued).toBe(queued);
      expect(saved.attempts).toEqual({});
      if (intent) {
        expect(saved.completion_intents[bead_id]).toMatchObject({
          session_pr: true,
          target_base: 'release',
          subject: { pr_url, base_sha: observed_base, head_sha: HEAD }
        });
      } else {
        expect(saved.completion_intents[bead_id]).toBeUndefined();
      }
    }
  );

  test('queues the eligible rows and wakes the driver', () => {
    const store = park(createQueueStore(), ['UI-1']);
    const { auto, notifyChanged, kick } = enroller(store);

    const r = auto.enroll();

    expect(r).toMatchObject({ applied: true, queued: 1 });
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1']);
    // Persist alone leaves the item in a queue nobody drains — the regression
    // this shape exists to prevent.
    expect(notifyChanged).toHaveBeenCalledWith(WS);
    expect(kick).toHaveBeenCalled();
  });

  test('records an automatic authority from the observed head and base', () => {
    const store = park(createQueueStore(), ['UI-1']);
    const { auto } = enroller(store);

    auto.enroll();

    // `source=automatic` is a durable contract (UI-58w8 §1), so the enroller
    // must supply the observed base alongside the head — an entry missing
    // either identity is enrolled with no authority at all.
    expect(store.snapshot(WS).merge_queue[0].authority).toMatchObject({
      source: 'automatic',
      requested_head_sha: HEAD,
      target_base: 'main'
    });
  });

  test('enrolls without an authority when the observed base is unreadable', () => {
    const store = park(createQueueStore(), ['UI-1']);
    const { auto } = enroller(store, { bases: { 'UI-1': null } });

    auto.enroll();

    expect(store.snapshot(WS).merge_queue[0].authority).toBeUndefined();
  });

  test('does not queue a row whose head SHA cannot be read', () => {
    const store = park(createQueueStore(), ['UI-1']);
    const { auto, kick } = enroller(store, { heads: { 'UI-1': null } });

    const r = auto.enroll();

    expect(r.applied).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  test('passes over a row excluded at the same head', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: HEAD,
      reason: 'refused'
    });
    const { auto } = enroller(store);

    const r = auto.enroll();

    expect(r.applied).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('re-queues once the head moves, dropping the record', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'b'.repeat(40),
      reason: 'refused'
    });
    const { auto } = enroller(store);

    const r = auto.enroll();

    expect(r.applied).toBe(true);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('prunes the record of a row that left the lane entirely', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'GONE-1',
      head_sha: HEAD,
      reason: 'refused'
    });
    const { auto } = enroller(store, { eligible: [], lane: ['UI-1'] });

    const r = auto.enroll();

    expect(r.applied).toBe(true);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('emits nothing when there is nothing to enroll or prune', () => {
    const store = park(createQueueStore(), ['UI-1']);
    const { auto, notifyChanged, kick } = enroller(store, { eligible: [] });

    const r = auto.enroll();

    expect(r.applied).toBe(false);
    expect(notifyChanged).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
  });

  test('passes an unreadable verify declaration as invalid', () => {
    const store = park(createQueueStore(), ['UI-1']);
    /** @type {{ declaration_state: string, base_sha: string|null }|null} */
    let observed_state = null;
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => {
        throw new Error('unreadable');
      },
      headSha: () => HEAD,
      lane: () => [{ bead_id: 'UI-1', external: false }],
      candidates: (_workspace, _queue, verify_state) => {
        observed_state = verify_state;
        return [];
      },
      notifyChanged: vi.fn(),
      kick: vi.fn(async () => {})
    });

    const result = auto.enroll();

    expect(result.queued).toBe(0);
    expect(observed_state).toEqual({
      declaration_state: 'invalid',
      base_sha: null,
      error: 'unreadable'
    });
  });

  test('carries no error when the declaration is invalid without throwing', () => {
    const store = park(createQueueStore(), ['UI-1']);
    /** @type {any} */
    let observed_state = null;
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => ({ declaration_state: 'invalid', base_sha: null }),
      headSha: () => HEAD,
      lane: () => [{ bead_id: 'UI-1', external: false }],
      candidates: (_workspace, _queue, verify_state) => {
        observed_state = verify_state;
        return [];
      },
      notifyChanged: vi.fn(),
      kick: vi.fn(async () => {})
    });

    auto.enroll();

    expect(observed_state).toEqual({
      declaration_state: 'invalid',
      base_sha: null
    });
  });

  test('does not enroll an old-base verify receipt', () => {
    const store = park(createQueueStore(), ['UI-1']);
    const runtime = getWorkerRuntime();
    runtime.prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-1',
        head_sha: HEAD,
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha: HEAD },
      merge_decision: NOTHING_PENDING
    });
    runtime.prObservations.recordVerify(WS, 'UI-1', {
      effective_base_sha: 'b'.repeat(40),
      head_sha: HEAD,
      ok: true,
      reason: 'ok',
      at: 1
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => ({
        declaration_state: 'present',
        base_sha: 'c'.repeat(40)
      }),
      headSha: () => HEAD,
      notifyChanged: vi.fn(),
      kick: vi.fn(async () => {})
    });

    const result = auto.enroll();

    expect(result.queued).toBe(0);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('does not enroll a clean row when repo-ops policy is invalid', () => {
    const store = park(createQueueStore(), ['UI-1']);
    getWorkerRuntime().prObservations.record(WS, 'UI-1', {
      pr: {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-1',
        head_sha: HEAD,
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha: HEAD },
      merge_decision: NOTHING_PENDING
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('invalid'),
      headSha: () => HEAD,
      notifyChanged: vi.fn(),
      kick: vi.fn(async () => {})
    });

    const result = auto.enroll();

    expect(result.queued).toBe(0);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('atomically creates a root completion intent for repairable red', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.updateAttempt(WS, {
      attempt_id: 'att-UI-1',
      patch: {
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('present'),
      headSha: () => HEAD,
      lane: () => [{ bead_id: 'UI-1', external: false }],
      candidates: () => [
        { bead_id: 'UI-1', external: false, repairable: true }
      ],
      completionSeed: () => ({
        source_attempt_id: 'att-UI-1',
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id: 'UI-1',
          pr_url: 'https://github.com/o/r/pull/1',
          head_sha: HEAD,
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      })
    });
    const before = store.snapshot(WS).revision;

    const result = auto.enroll();

    const queue = store.snapshot(WS);
    expect(result.applied).toBe(true);
    expect(queue.revision).toBe(before + 1);
    expect(queue.merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: null,
        authority: {
          id: expect.any(String),
          source: 'automatic',
          granted_at: expect.any(Number),
          requested_head_sha: HEAD,
          target_base: 'main'
        }
      }
    ]);
    expect(queue.completion_intents['UI-1']).toMatchObject({
      target_base: 'main',
      phase: 'gating',
      subject: { role: 'root', bead_id: 'UI-1', head_sha: HEAD }
    });
  });

  test('anchors auto completion intake to the exact source attempt', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.updateAttempt(WS, {
      attempt_id: 'att-UI-1',
      patch: {
        repo: '/repo',
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('present'),
      headSha: () => HEAD,
      lane: () => [{ bead_id: 'UI-1', external: false }],
      candidates: () => [
        { bead_id: 'UI-1', external: false, repairable: true }
      ],
      completionSeed: () => ({
        source_attempt_id: 'att-UI-1',
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id: 'UI-1',
          pr_url: 'https://github.com/o/r/pull/1',
          head_sha: HEAD,
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      })
    });

    const result = auto.enroll();

    expect(result.applied).toBe(true);
    expect(store.snapshot(WS).attempts['att-UI-1']).toMatchObject({
      completion_root_id: 'UI-1',
      completion_op_id: null
    });
    expect(store.snapshot(WS).completion_intents['UI-1']).not.toHaveProperty(
      'source_attempt_id'
    );
  });

  test('rejects auto completion intake when its source attempt belongs elsewhere', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.updateAttempt(WS, {
      attempt_id: 'att-UI-1',
      patch: {
        repo: '/repo',
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('present'),
      headSha: () => HEAD,
      lane: () => [{ bead_id: 'UI-1', external: false }],
      candidates: () => [
        { bead_id: 'UI-1', external: false, repairable: true }
      ],
      completionSeed: () => ({
        source_attempt_id: 'foreign-attempt',
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id: 'UI-1',
          pr_url: 'https://github.com/o/r/pull/1',
          head_sha: HEAD,
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      })
    });

    const result = auto.enroll();
    const queue = store.snapshot(WS);

    expect(result.applied).toBe(false);
    expect(queue.completion_intents).toEqual({});
    expect(queue.merge_queue).toEqual([]);
    expect(queue.attempts['att-UI-1'].completion_root_id).toBe(null);
  });

  test.each(['green', 'conflict'])(
    'atomically creates a root completion intent for worker-owned %s',
    (kind) => {
      const store = park(createQueueStore(), ['UI-1']);
      store.toggleAutoMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        on: true
      });
      const auto = createAutoMerge({
        workspace: WS,
        store,
        verifyState: () => verifyPolicy('present'),
        headSha: () => HEAD,
        lane: () => [{ bead_id: 'UI-1', external: false }],
        candidates: () => [{ bead_id: 'UI-1', external: false, kind }],
        completionSeed: () => ({
          source_attempt_id: 'att-UI-1',
          target_base: 'main',
          subject: {
            role: 'root',
            bead_id: 'UI-1',
            pr_url: 'https://github.com/o/r/pull/1',
            head_sha: HEAD,
            base_sha: 'b'.repeat(40),
            merged_sha: null
          }
        })
      });

      const result = auto.enroll();

      expect(result.applied).toBe(true);
      expect(store.snapshot(WS).completion_intents['UI-1']).toMatchObject({
        phase: 'gating',
        subject: { bead_id: 'UI-1', head_sha: HEAD }
      });
    }
  );
});

describe('worker/auto-merge — 워커 소유 Bead 비후보 (UI-b8n8 §접근 A)', () => {
  /**
   * The enroller wired to the REAL lane + candidate judgment, which reads the
   * process-wide external registry — the surface the exclusion acts on.
   *
   * @param {any} store
   */
  function realEnroller(store) {
    return createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('absent'),
      headSha: () => HEAD,
      notifyChanged: vi.fn(),
      kick: vi.fn(async () => {})
    });
  }

  test('does not enroll a quick_fix attempt naturally lacking pr_url and pr_wait', () => {
    const runtime = getWorkerRuntime();
    runtime.externalPrs.clear();
    runtime.externalPrs.replace(WS, []);
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-QF-1',
        bead_id: 'QF-1',
        target_base: 'main',
        quickfix_lane: true
      }
    });

    const result = realEnroller(store).enroll();

    // The default candidate judgment only sees PR-backed pr_wait/external rows.
    expect(result.queued).toBe(0);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('takes no candidate for a bead the external scan excluded', () => {
    const runtime = getWorkerRuntime();
    runtime.externalPrs.clear();
    // What §접근 A produces: a running bead is simply absent from the registry,
    // and the merge lane has no other way to learn about it.
    runtime.externalPrs.replace(WS, []);
    const store = createQueueStore();

    const r = realEnroller(store).enroll();

    expect(r.queued).toBe(0);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('skips a merged external row without a cleanup failure record (UI-exua)', () => {
    const runtime = getWorkerRuntime();
    runtime.externalPrs.clear();
    runtime.externalPrs.replace(WS, [
      { bead_id: 'X1', pr_url: 'https://github.com/o/r/pull/9', pr_number: 9 }
    ]);
    runtime.prObservations.record(WS, 'X1', {
      pr: {
        number: 9,
        url: 'https://github.com/o/r/pull/9',
        state: 'MERGED',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'X1',
        base_ref: 'main',
        head_sha: HEAD
      }
    });
    const store = createQueueStore();

    const r = realEnroller(store).enroll();

    // UI-exua: merged external rows without cleanup_failed converge through the
    // automatic cleanup path, so bulk enrollment no longer takes them.
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(r.queued).toBe(0);
  });
});

describe('worker/auto-merge — 구독 (UI-yk55 §4.1/§4.3)', () => {
  test('enrolls one observed head across server restarts before and after registration', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const cold = enroller(store, { heads: { 'UI-1': null } });
    cold.auto.start();
    cold.emit();
    cold.auto.stop();

    for (let restart = 0; restart < 2; restart++) {
      const live = enroller(createQueueStore());
      live.auto.start();
      live.emit();
      live.emit();
      live.auto.stop();
    }

    expect(createQueueStore().snapshot(WS).merge_queue).toMatchObject([
      { bead_id: 'UI-1', authority: { requested_head_sha: HEAD } }
    ]);
  });
  test('does nothing at all while the toggle is off', () => {
    const store = park(createQueueStore(), ['UI-1']);
    const { auto, emit, kick } = enroller(store);
    auto.start();

    emit();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  test('enrolls on a queue-changed while the toggle is on', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const { auto, emit } = enroller(store);
    auto.start();

    emit();

    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1']);
  });

  test('a re-entrant event coalesces instead of recursing', () => {
    const store = park(createQueueStore(), ['UI-1', 'UI-2']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    /** @type {Array<(ws: string) => void>} */
    const listeners = [];
    let enrolments = 0;
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('present'),
      headSha: () => HEAD,
      lane: () => [
        { bead_id: 'UI-1', external: false },
        { bead_id: 'UI-2', external: false }
      ],
      candidates: () => {
        enrolments += 1;
        return [
          { bead_id: 'UI-1', external: false },
          { bead_id: 'UI-2', external: false }
        ];
      },
      completionSeed: (_workspace, _queue, bead_id) => ({
        source_attempt_id: `att-${bead_id}`,
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id,
          pr_url: `https://github.com/o/r/pull/${bead_id}`,
          head_sha: HEAD,
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      }),
      // The REAL wiring: enrolment emits the very event it subscribes to.
      notifyChanged: (ws_key) => {
        for (const fn of [...listeners]) {
          fn(ws_key);
        }
      },
      subscribeQueueChanged: (fn) => {
        listeners.push(fn);
        return () => {};
      }
    });
    auto.start();

    listeners[0](WS);

    // Two passes, not a stack: the re-entrant event coalesces into one re-run,
    // and that re-run finds nothing new — which is what terminates the loop
    // (§4.3).
    expect(enrolments).toBe(2);
    expect(store.snapshot(WS).merge_queue.length).toBe(2);
  });

  test('stop() releases the subscription', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const { auto, emit, listeners } = enroller(store);
    auto.start();

    auto.stop();
    emit();

    expect(listeners.length).toBe(0);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a throwing scan is swallowed so the manual path survives', () => {
    const store = park(createQueueStore(), ['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('present'),
      headSha: () => HEAD,
      lane: () => {
        throw new Error('boom');
      },
      subscribeQueueChanged: () => () => {}
    });

    expect(() => auto.scan()).not.toThrow();
  });
});

describe('worker/auto-merge — 보관 (UI-sd12 §3.3)', () => {
  /**
   * A conflicting local row: eligible for enrolment under any readable
   * repo-ops policy, so only the shelf can keep it out.
   *
   * @param {string} bead_id
   */
  function observeConflict(bead_id) {
    getWorkerRuntime().prObservations.record(WS, bead_id, {
      pr: {
        number: 1,
        url: `https://github.com/o/r/pull/${bead_id}`,
        state: 'OPEN',
        mergeable: 'CONFLICTING',
        merge_state_status: 'DIRTY',
        head_ref: bead_id,
        head_sha: HEAD,
        base_ref: 'main'
      },
      review_receipt: { state: 'current', head_sha: HEAD },
      merge_decision: NOTHING_PENDING
    });
  }

  /**
   * A workspace with auto-merge ON, one shelved conflicting row, and the
   * enroller wired to the REAL lane and candidate judgment.
   */
  function shelvedWorkspace() {
    getWorkerRuntime().externalPrs.clear();
    const store = park(createQueueStore(), ['UI-shelf']);
    observeConflict('UI-shelf');
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-shelf',
      on: true
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('absent'),
      notifyChanged: vi.fn(),
      kick: vi.fn(async () => {})
    });
    return { store, auto };
  }

  test('does not enroll a shelved row while auto merge is on', () => {
    const { store, auto } = shelvedWorkspace();

    auto.scan();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('enrolls the row on the pass after it is unshelved', () => {
    const { store, auto } = shelvedWorkspace();
    store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-shelf',
      on: false
    });

    auto.scan();

    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-shelf']);
  });
});

describe('worker/auto-merge — a placed issue a session delivered (UI-o4po)', () => {
  const BEAD = 'UI-placed';
  const PR_URL = 'https://github.com/o/r/pull/920';

  /**
   * Observe the session's PR as its poller pass would.
   *
   * @param {{ pr?: Partial<import('./gh.js').PrDetail>, session_base_sha?: string|null, foreign?: import('./pr-observations.js').ForeignObservation }} [input]
   */
  function observe(input = {}) {
    getWorkerRuntime().prObservations.record(WS, BEAD, {
      pr: {
        number: 920,
        url: PR_URL,
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: BEAD,
        head_sha: HEAD,
        base_ref: 'main',
        ...input.pr
      },
      review_receipt: { state: 'current', head_sha: HEAD },
      merge_decision: NOTHING_PENDING,
      ...(input.session_base_sha === undefined
        ? {}
        : { session_base_sha: input.session_base_sha }),
      ...(input.foreign ? { foreign: input.foreign } : {})
    });
  }

  /**
   * A workspace merging automatically whose placed issue the poller moved into
   * PR wait, wired to the REAL lane, candidate and seed judgments.
   *
   * @param {string} [lane]
   */
  function placedWorkspace(lane = 's1') {
    getWorkerRuntime().externalPrs.clear();
    getWorkerRuntime().prObservations.prune(WS, []);
    const store = createQueueStore();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: BEAD,
      lane
    });
    store.reconcileExternalPrWait(WS, {
      bead_id: BEAD,
      pr_url: PR_URL,
      head_ref: BEAD
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('absent')
    });
    return { store, auto };
  }

  test.each(['s1', 'parallel'])(
    'queues the PR of an issue placed in lane %s as a session PR',
    (lane) => {
      const { store, auto } = placedWorkspace(lane);
      observe({ session_base_sha: 'b'.repeat(40) });

      auto.scan();

      const queue = store.snapshot(WS);
      expect(queue.merge_queue.map((entry) => entry.bead_id)).toEqual([BEAD]);
      expect(queue.completion_intents[BEAD]).toMatchObject({
        session_pr: true,
        subject: { pr_url: PR_URL, base_sha: 'b'.repeat(40) }
      });
    }
  );

  test('leaves a conflicting PR to a person like any session PR', () => {
    const { store, auto } = placedWorkspace();
    observe({
      pr: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' },
      session_base_sha: 'b'.repeat(40)
    });

    auto.scan();

    const queue = store.snapshot(WS);
    expect([queue.merge_queue, queue.auto_merge_skips]).toEqual([[], {}]);
  });

  test('queues a pinned foreign PR without a completion root, as unplaced', () => {
    const { store, auto } = placedWorkspace();
    observe({
      foreign: {
        slug: 'o/r',
        repo_name: 'r',
        base: 'main',
        path: '/foreign',
        handoff: null,
        base_sha: null,
        verify_declared: false
      }
    });

    auto.scan();

    const queue = store.snapshot(WS);
    expect(queue.merge_queue.map((entry) => entry.bead_id)).toEqual([BEAD]);
    expect(queue.completion_intents).toEqual({});
  });

  test('records once why a PR whose base could not be read stays out', () => {
    const { store, auto } = placedWorkspace();
    observe({ session_base_sha: null });

    auto.scan();
    const { revision } = store.snapshot(WS);
    auto.scan();

    expect(store.snapshot(WS).auto_merge_skips[BEAD]).toMatchObject({
      head_sha: HEAD,
      reason: 'session_base_unreadable'
    });
    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('names a run that recorded no base commit as the reason', () => {
    getWorkerRuntime().externalPrs.clear();
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'run-1', bead_id: BEAD }
    });
    store.moveToPrWait(WS, {
      bead_id: BEAD,
      attempt_id: 'run-1',
      patch: { status: 'done' }
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    observe();
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('absent')
    });

    auto.scan();

    expect(store.snapshot(WS).auto_merge_skips[BEAD]?.reason).toBe(
      'attempt_base_missing'
    );
  });

  test('records no reason before the base was looked up', () => {
    const { store, auto } = placedWorkspace();
    observe();

    auto.scan();

    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('queues the PR and drops the reason once its base is read', () => {
    const { store, auto } = placedWorkspace();
    observe({ session_base_sha: null });
    auto.scan();
    observe({ session_base_sha: 'b'.repeat(40) });

    auto.scan();

    const queue = store.snapshot(WS);
    expect(queue.merge_queue.map((entry) => entry.bead_id)).toEqual([BEAD]);
    expect(queue.auto_merge_skips).toEqual({});
  });

  test('keeps a merge a person already asked for', () => {
    const { store, auto } = placedWorkspace();
    observe({ session_base_sha: null });
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: BEAD }]
    });

    auto.scan();

    expect(
      store.snapshot(WS).merge_queue.map((entry) => entry.bead_id)
    ).toEqual([BEAD]);
  });

  test('lets [일괄 머지] take the PR after automatic merging is turned off', () => {
    const { store, auto } = placedWorkspace();
    observe({ session_base_sha: null });
    auto.scan();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: false
    });

    const result = auto.enroll({
      expected_revision: store.snapshot(WS).revision
    });

    expect(result.queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      BEAD
    ]);
  });
});

describe('worker/auto-merge — 외부 PR 사람 처리 필요 재등록 (UI-gsba §3.3)', () => {
  const REASON = 'foreign_handoff:foreign_conflict_needs_human';

  /** A PR observation whose foreign target carries the given handoff. */
  function observe(
    /** @type {{ error?: string|null, handoff?: string|null, pr?: boolean }} */ input = {}
  ) {
    getWorkerRuntime().prObservations.record(WS, 'UI-1', {
      error: input.error ?? null,
      pr:
        input.pr === false
          ? null
          : {
              number: 1,
              url: 'https://github.com/o/r/pull/1',
              state: 'OPEN',
              mergeable: 'MERGEABLE',
              merge_state_status: 'CLEAN',
              head_ref: 'UI-1',
              head_sha: HEAD,
              base_ref: 'main'
            },
      foreign: {
        slug: 'o/r',
        repo_name: 'r',
        base: 'main',
        path: '/repo/r',
        handoff: input.handoff ?? null,
        base_sha: null,
        verify_declared: null
      }
    });
  }

  /**
   * A root whose completion intent stopped with `reason`, and an enroller that
   * reads the real observation cache unless `foreignCleared` is injected.
   *
   * @param {string} reason
   * @param {((bead_id: string) => boolean)} [foreignCleared]
   */
  function terminalWorkspace(reason, foreignCleared) {
    getWorkerRuntime().prObservations.prune(WS, []);
    const store = park(createQueueStore(), ['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      source_attempt_id: 'att-UI-1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-1',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: HEAD,
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      terminal: {
        reason,
        stage: 'coordinator',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 99
      }
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('present'),
      headSha: () => HEAD,
      baseRef: () => 'main',
      lane: () => [{ bead_id: 'UI-1', external: false }],
      candidates: () => [{ bead_id: 'UI-1', external: false }],
      completionSeed: () => ({
        source_attempt_id: 'att-UI-1',
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id: 'UI-1',
          pr_url: 'https://github.com/o/r/pull/1',
          head_sha: HEAD,
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      }),
      ...(foreignCleared ? { foreignCleared } : {})
    });
    return { store, auto };
  }

  test('revives a handoff intent whose latest observation carries no cause', () => {
    const { store, auto } = terminalWorkspace(REASON);
    observe();

    auto.enroll();

    const queue = store.snapshot(WS);
    expect(queue.completion_intents['UI-1']).toMatchObject({
      phase: 'gating',
      terminal_reason: null,
      resumed_terminal: { reason: REASON }
    });
    expect(queue.merge_queue.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-1'
    ]);
  });

  test('keeps a handoff intent terminal while the observation still carries the cause', () => {
    const { store, auto } = terminalWorkspace(REASON);
    observe({
      error: REASON,
      handoff: 'foreign_conflict_needs_human'
    });

    auto.enroll();

    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe(
      'needs_human'
    );
  });

  test('keeps a handoff intent terminal when the observation recorded an error', () => {
    const { store, auto } = terminalWorkspace(REASON);
    observe({ error: 'gh_empty', pr: false });

    auto.enroll();

    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe(
      'needs_human'
    );
  });

  test('keeps a handoff intent terminal when nothing was observed', () => {
    const { store, auto } = terminalWorkspace(REASON);

    auto.enroll();

    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe(
      'needs_human'
    );
  });

  test('keeps a handoff intent terminal when the injected check answers false', () => {
    const { store, auto } = terminalWorkspace(REASON, () => false);
    observe();

    auto.enroll();

    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe(
      'needs_human'
    );
  });

  test('revives a handoff intent when the injected check answers true', () => {
    const { store, auto } = terminalWorkspace(REASON, () => true);

    auto.enroll();

    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe('gating');
  });

  test('keeps a deploy handoff intent terminal although the observation is clear', () => {
    const { store, auto } = terminalWorkspace(
      'foreign_handoff:foreign_deploy_unsupported'
    );
    observe();

    auto.enroll();

    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe(
      'needs_human'
    );
  });

  test('keeps a verify_red intent terminal although the observation is clear', () => {
    const { store, auto } = terminalWorkspace('verify_red');
    observe();

    auto.enroll();

    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe(
      'needs_human'
    );
  });
});

describe('worker/auto-merge — draft PRs (UI-yvny §1, §2)', () => {
  const bead_id = 'UI-draft';

  afterEach(() => {
    getWorkerRuntime().prObservations.clear();
  });

  /**
   * An enroller over the real eligibility judgment, for one Worker PR whose
   * draft flag and mergeability the test sets.
   *
   * @param {{ automatic?: boolean }} [options]
   */
  function draftable({ automatic = true } = {}) {
    const store = park(createQueueStore(), [bead_id]);
    /** @param {boolean} on */
    const toggle = (on) =>
      store.toggleAutoMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        on
      });
    toggle(automatic);
    const auto = createAutoMerge({
      workspace: WS,
      store,
      lane: () => [{ bead_id, external: false }],
      verifyState: () => verifyPolicy('absent')
    });
    /** @param {Partial<import('./gh.js').PrDetail>} [pr] */
    const observe = (pr = {}) =>
      getWorkerRuntime().prObservations.record(WS, bead_id, {
        pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: bead_id,
          head_sha: HEAD,
          base_ref: 'main',
          is_draft: false,
          ...pr
        },
        review_receipt: { state: 'current', head_sha: HEAD },
        merge_decision: NOTHING_PENDING
      });
    return { store, auto, observe, toggle };
  }

  test.each([
    { mergeable: 'MERGEABLE', merge_state_status: 'CLEAN' },
    { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
  ])('enrolls no $merge_state_status draft', (mergeability) => {
    const { auto, observe } = draftable();
    observe({ ...mergeability, is_draft: true });

    const result = auto.enroll();

    expect(result.queued).toBe(0);
  });

  test('enrolls the same commit again once a queued PR is no longer a draft', async () => {
    const { store, auto, observe } = draftable();
    observe();
    auto.enroll();
    const entry = observe({ is_draft: true });
    const driver = createCompletionActionDriver({
      workspace: WS,
      store,
      prActions: {
        completionGate: async () => ({
          ok: true,
          target_base: 'main',
          base_sha: 'b'.repeat(40),
          subject: store.snapshot(WS).completion_intents[bead_id].subject,
          verdict: evaluateMergeGate(entry, {
            review_receipt_state: 'current',
            verify_receipt_state: { declaration_state: 'absent', receipt: null }
          }),
          evidence: {}
        })
      }
    });
    await createCompletionIntentCoordinator({
      workspace: WS,
      store,
      observe: driver.observe,
      onAction: driver.onAction
    }).reconcile();
    const while_draft = [
      store.snapshot(WS).merge_queue.length,
      auto.enroll().queued
    ];
    observe();

    const back = auto.enroll();

    expect(while_draft).toEqual([0, 0]);
    expect(back.queued).toBe(1);
    expect(back.queue.completion_intents[bead_id]).toMatchObject({
      phase: 'gating',
      subject: { head_sha: HEAD }
    });
  });

  test('leaves a commit whose sent merge a draft kept from landing to a new [머지] (UI-yvny §4)', () => {
    const { store, auto, observe } = draftable();
    const pr_url = 'https://github.com/o/r/pull/1';
    observe();
    auto.enroll();
    store.recordMergeSend(WS, {
      request_id: 'request-1',
      bead_id,
      pr_url,
      head_sha: HEAD,
      target_base: 'main',
      turn_id: null,
      sent_at: 1,
      deadline_at: 2,
      process: null,
      exit: null
    });
    store.settleUnlandedMerge(WS, {
      pr_url,
      request_id: 'request-1',
      head_sha: HEAD,
      reason: 'pr_draft'
    });
    observe({ is_draft: false });
    const restarted = createQueueStore();

    const queued = [store, restarted].map(
      (from) =>
        createAutoMerge({
          workspace: WS,
          store: from,
          lane: () => [{ bead_id, external: false }],
          verifyState: () => verifyPolicy('absent')
        }).enroll().queued
    );
    const clicked = restarted.forceDirectMerge(WS, {
      bead_id,
      pr_url,
      pr_number: 1,
      head_sha: HEAD,
      target_base: 'main'
    });

    expect(queued).toEqual([0, 0]);
    expect(clicked.queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      bead_id
    ]);
  });

  test.each([
    {
      item: 'an item that had no completion root',
      /** @param {ReturnType<typeof draftable>} h */
      end: ({ store }) => {
        const pr_url = 'https://github.com/o/r/pull/1';
        store.recordMergeSend(WS, {
          request_id: 'request-1',
          bead_id,
          pr_url,
          head_sha: HEAD,
          target_base: 'main',
          turn_id: null,
          sent_at: 1,
          deadline_at: 2,
          process: null,
          exit: null
        });
        store.settleUnlandedMerge(WS, {
          pr_url,
          request_id: 'request-1',
          head_sha: HEAD,
          reason: 'pr_draft'
        });
      }
    },
    {
      item: 'a paused completion root',
      /** @param {ReturnType<typeof draftable>} h */
      end: ({ store, auto, toggle }) => {
        toggle(true);
        auto.enroll();
        toggle(false);
        store.pauseCompletionIntent(WS, { root_bead_id: bead_id });
        store.recordMergeSkip(WS, {
          bead_id,
          head_sha: HEAD,
          reason: 'retry_exhausted:pr_draft'
        });
      }
    }
  ])(
    'leaves the ended commit of $item to a new [머지] when automatic merge is turned on (UI-yvny §4)',
    ({ end }) => {
      const h = draftable({ automatic: false });
      h.observe();
      end(h);
      h.toggle(true);

      const enrolled = h.auto.enroll();
      const clicked = h.store.forceDirectMerge(WS, {
        bead_id,
        pr_url: 'https://github.com/o/r/pull/1',
        pr_number: 1,
        head_sha: HEAD,
        target_base: 'main'
      });

      expect(enrolled.queued).toBe(0);
      expect(enrolled.queue.auto_merge_skips[bead_id].reason).toBe(
        'retry_exhausted:pr_draft'
      );
      expect(clicked.queue.merge_queue).toMatchObject([{ bead_id }]);
    }
  );
});

describe('worker/auto-merge — the merge decision of the user (UI-yvny §3)', () => {
  const bead_id = 'UI-asked';
  const pr_url = 'https://github.com/o/r/pull/7';

  afterEach(() => {
    getWorkerRuntime().externalPrs.clear();
    getWorkerRuntime().prObservations.clear();
  });

  /**
   * One green open PR of a marked issue under a real poller, whose every fanout
   * runs the enroller the way a queue change does in a server.
   *
   * @param {'Worker'|'session'} owner
   * @param {Record<string, unknown>} [metadata] - What the issue carries now.
   * @param {{ head_sha: string }} [tip] - The commit the PR is at now.
   */
  function marked(
    owner,
    metadata = { merge_decision: 'user' },
    tip = { head_sha: HEAD }
  ) {
    const { externalPrs, prObservations } = getWorkerRuntime();
    const store = createQueueStore();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    if (owner === 'session') {
      externalPrs.replace(WS, [{ bead_id, pr_url, pr_number: 7 }]);
    } else {
      const attempt_id = `att-${bead_id}`;
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id,
          bead_id,
          target_base: 'main',
          base_oid: 'b'.repeat(40)
        }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id,
        patch: {
          status: 'done',
          finished_at: 1,
          verify_result: /** @type {any} */ ({
            ok: true,
            reason: 'ok',
            pr_url,
            pr_number: 7
          })
        }
      });
    }
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => verifyPolicy('absent')
    });
    const poller = createPrPoller({
      workspace: WS,
      repo: WS,
      store,
      observations: prObservations,
      gitRun: async () => ({
        code: 0,
        stdout: `${'b'.repeat(40)}\trefs/heads/main\n`,
        stderr: ''
      }),
      getSubscriberCount: () => 1,
      external: { refresh: async () => {}, list: () => externalPrs.list(WS) },
      gh: {
        repoSlug: async () => 'o/r',
        prDetail: async () => ({
          state: 'ok',
          data: {
            number: 7,
            url: pr_url,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            merge_state_status: 'CLEAN',
            head_ref: bead_id,
            head_sha: tip.head_sha,
            base_ref: 'main',
            is_draft: false
          }
        })
      },
      readIssue: async () => ({
        status: 'resolved',
        metadata: { route: 'quick_fix', ...metadata }
      }),
      notifyChanged: () => auto.scan()
    });
    return { store, poller };
  }

  test.each(/** @type {const} */ (['Worker', 'session']))(
    'never queues a marked %s PR from its first observation on',
    async (owner) => {
      const { store, poller } = marked(owner);
      await poller.tick();
      const first = store.snapshot(WS);

      await poller.tick();

      const passes = [first, store.snapshot(WS)];
      expect(passes.map((queue) => queue.merge_queue)).toEqual([[], []]);
      expect(
        passes.map((queue) => queue.merge_shelved[bead_id]?.source)
      ).toEqual(['merge_decision', 'merge_decision']);
    }
  );

  test.each([
    { commit: 'the same commit', head_sha: HEAD },
    { commit: 'a commit pushed meanwhile', head_sha: 'd'.repeat(40) }
  ])(
    'queues $commit of a session PR it had queued before once a restart and the hold are over',
    async ({ head_sha }) => {
      /** @type {Record<string, unknown>} */
      const metadata = {};
      const tip = { head_sha: HEAD };
      const { store, poller } = marked('session', metadata, tip);
      await poller.tick();
      const first = store.snapshot(WS);
      metadata.merge_decision = 'user';
      await poller.tick();
      const held = store.snapshot(WS);
      tip.head_sha = head_sha;
      getWorkerRuntime().prObservations.clear();
      store.setMergeShelved(WS, {
        expected_revision: held.revision,
        bead_id,
        on: false,
        released_pr_url: pr_url
      });

      await poller.tick();

      const passes = [first, held, store.snapshot(WS)];
      expect(
        passes.map((queue) => queue.merge_queue.map((entry) => entry.bead_id))
      ).toEqual([[bead_id], [], [bead_id]]);
    }
  );
});
