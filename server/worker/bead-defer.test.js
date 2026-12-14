import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  applyRevive,
  deferOriginRefusal,
  deferredUnblockedIds,
  hasBlocksEdge,
  revivalTargetOf
} from './bead-defer.js';
import { matchesCreatedFollowup } from './human-wait-live.js';
import { createHumanWaitStore } from './human-wait-store.js';
import { createHumanWaitService, parseHumanWait } from './human-wait.js';
import { createLockManager } from './locks.js';
import { createRunnableCache } from './runnable-cache.js';

const PR_URL = 'https://github.com/o/r/pull/7';

describe('deferredUnblockedIds (UI-0d9i §3.3)', () => {
  test('reads each cut dependent once in first-seen order', () => {
    const notes = [
      '사유 한 줄',
      'deferred-unblocked: UI-2',
      '  deferred-unblocked: UI-3  ',
      'deferred-unblocked: UI-2'
    ].join('\n');

    const ids = deferredUnblockedIds(notes);

    expect(ids).toEqual(['UI-2', 'UI-3']);
  });

  test('ignores lines that only mention the prefix mid-sentence', () => {
    const ids = deferredUnblockedIds('see deferred-unblocked: UI-2');

    expect(ids).toEqual([]);
  });

  test('returns nothing for absent notes', () => {
    const ids = deferredUnblockedIds(undefined);

    expect(ids).toEqual([]);
  });
});

describe('deferOriginRefusal (UI-0d9i §3.3, §4)', () => {
  test.each([
    [{ status: 'open', metadata: { pr_url: PR_URL } }, null],
    [{ status: 'open' }, null],
    [
      { status: 'in_progress', metadata: { pr_url: PR_URL } },
      'invalid_defer_origin'
    ],
    [{ status: 'resolved', metadata: {} }, 'invalid_defer_origin'],
    [{ status: 'closed' }, 'invalid_defer_origin'],
    [{ status: 'deferred', metadata: { pr_url: PR_URL } }, 'already_deferred'],
    [{ status: 'resolved', metadata: { pr_url: PR_URL } }, null]
  ])('judges %o as %s', (issue, expected) => {
    const refusal = deferOriginRefusal(issue);

    expect(refusal).toBe(expected);
  });
});

describe('hasBlocksEdge', () => {
  test('reads an issue row carrying a blocks dependency_type', () => {
    const rows = [{ id: 'UI-1', dependency_type: 'blocks' }];

    expect(hasBlocksEdge(rows, 'UI-1')).toBe(true);
  });

  test('ignores a non-blocks edge to the same bead', () => {
    const rows = [{ id: 'UI-1', dependency_type: 'discovered-from' }];

    expect(hasBlocksEdge(rows, 'UI-1')).toBe(false);
  });

  test('reads an edge-format row', () => {
    const rows = [{ issue_id: 'UI-2', depends_on_id: 'UI-1', type: 'blocks' }];

    expect(hasBlocksEdge(rows, 'UI-1')).toBe(true);
  });
});

describe('revivalTargetOf (UI-0d9i §3.3)', () => {
  test.each([
    ['OPEN', 'resolved'],
    ['MERGED', 'resolved'],
    ['CLOSED', 'open']
  ])('maps a %s PR to %s', async (state, target) => {
    const read = /** @type {any} */ (vi.fn(async () => ({ ok: true, state })));

    const judged = await revivalTargetOf(
      { metadata: { pr_url: PR_URL } },
      read
    );

    expect(judged).toMatchObject({ ok: true, target, pr_state: state });
    expect(read).toHaveBeenCalledWith('o/r', 7);
  });

  test('maps a bead without pr_url to open without reading a PR', async () => {
    const read = vi.fn();

    const judged = await revivalTargetOf({ metadata: {} }, read);

    expect(judged).toMatchObject({ ok: true, target: 'open', pr_state: null });
    expect(read).not.toHaveBeenCalled();
  });

  test('fails with no target when the PR cannot be read', async () => {
    const read = /** @type {any} */ (
      vi.fn(async () => ({ ok: false, reason: 'gh_failed' }))
    );

    const judged = await revivalTargetOf(
      { metadata: { pr_url: PR_URL } },
      read
    );

    expect(judged).toEqual({
      ok: false,
      reason: 'pr_lookup_failed',
      message: 'gh_failed',
      pr_url: PR_URL
    });
  });

  test('fails when the reader throws', async () => {
    const read = /** @type {any} */ (
      vi.fn(async () => {
        throw new Error('spawn');
      })
    );

    const judged = await revivalTargetOf(
      { metadata: { pr_url: PR_URL } },
      read
    );

    expect(judged).toMatchObject({ ok: false, reason: 'pr_lookup_failed' });
  });

  test('fails when the pinned foreign target cannot be resolved', async () => {
    const read = vi.fn();

    const judged = await revivalTargetOf(
      {
        metadata: {
          pr_url: PR_URL,
          foreign_repo: 'https://github.com/other/target.git',
          foreign_path: '/tmp/other',
          foreign_base: 'main'
        }
      },
      read
    );

    expect(judged).toMatchObject({ ok: false, reason: 'pr_lookup_failed' });
    expect(read).not.toHaveBeenCalled();
  });

  test('reads a pinned foreign PR from its pinned slug', async () => {
    const read = /** @type {any} */ (
      vi.fn(async () => ({ ok: true, state: 'OPEN' }))
    );

    await revivalTargetOf(
      {
        metadata: {
          pr_url: 'https://github.com/other/target/pull/12',
          foreign_repo: 'git@github.com:other/target.git',
          foreign_path: '/tmp/other',
          foreign_base: 'main'
        }
      },
      read
    );

    expect(read).toHaveBeenCalledWith('other/target', 12);
  });

  test('fails on a PR state it does not know', async () => {
    const read = /** @type {any} */ (
      vi.fn(async () => ({ ok: true, state: 'DRAFTED' }))
    );

    const judged = await revivalTargetOf(
      { metadata: { pr_url: PR_URL } },
      read
    );

    expect(judged).toMatchObject({ ok: false, reason: 'pr_lookup_failed' });
  });
});

test('refuses a resolved revival before any write when detail requests open', async () => {
  const bd = {
    show: vi.fn().mockResolvedValue({
      ok: true,
      data: { status: 'deferred', metadata: { pr_url: PR_URL } }
    }),
    run: vi.fn().mockResolvedValue({ code: 0 }),
    deps: vi.fn(),
    dependents: vi.fn(),
    listByIds: vi.fn()
  };

  const result = await applyRevive(bd, {
    bead_id: 'UI-1',
    expected_target: 'open',
    restore_edges: ['UI-2'],
    readPrState: async () => ({ ok: true, state: 'MERGED' })
  });

  expect(bd.run).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    outcome: 'refused',
    reason: 'revive_target_mismatch',
    target: 'resolved',
    write_applied: false
  });
});

describe('human-wait manager', () => {
  /** @type {string[]} */
  const dirs = [];
  const root = '/registered/workspace';
  const pinned = {
    attempt_id: 'owned',
    identity: { pid: 23, pgid: 23, started_at: 42 }
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * @param {Record<string, unknown>} [extra]
   */
  function fixture(extra = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'human-wait-'));
    dirs.push(dir);
    const fileFor = () => path.join(dir, 'wait.json');
    let withdrawn = false;
    const clock = { now: new Date('2026-12-09T16:00:00Z') };
    const issue = {
      status: 'in_progress',
      notes: '',
      metadata: /** @type {Record<string, string>} */ ({}),
      edges: [{ from: 'UI-1', to: 'UI-2', kind: 'blocks' }]
    };
    const stop = vi.fn(async () => null);
    const owns = vi.fn(() => true);
    const withdraw = vi.fn(() => {
      withdrawn = true;
      return null;
    });
    const write = vi.fn(async (_record, args) => {
      if (args[0] === 'defer') {
        issue.status = 'deferred';
        issue.notes = args[2].slice('--reason='.length);
      } else {
        issue.status = 'open';
      }
      return true;
    });
    const dependencies = {
      locks: createLockManager(),
      show: async () => structuredClone(issue),
      authorize: async () => pinned,
      owns,
      stop,
      withdraw,
      withdrawn: () => withdrawn,
      write,
      timezone: () => 'Asia/Seoul',
      now: () => clock.now
    };
    const make = () =>
      createHumanWaitService({
        ...dependencies,
        store: createHumanWaitStore(fileFor)
      });
    const input = parseHumanWait(
      {
        bead_id: 'UI-1',
        root_dir: root,
        request_id: 'wait-1',
        origin_status: 'in_progress',
        execution_generation: '42',
        kind: 'manual',
        reason: 'Wait for confirmation',
        ...extra
      },
      root
    );
    if (!input) {
      throw new Error('test input refused');
    }
    const manager = make();

    return { manager, make, input, issue, stop, withdraw, write, owns, clock };
  }

  const evidence = {
    attempt_id: 'owned',
    kind: 'automatic',
    wait_kind: 'fact',
    wait_target: 'The report records a passing result',
    request_evidence: 'The deployment log has no report yet',
    resume_verification: 'Compare the report SHA with the deployment SHA'
  };

  test('accepts automatic fact waits with all evidence', async () => {
    const f = fixture(evidence);

    const result = await f.manager.submit(f.input);

    expect(result.record).toMatchObject(evidence);
  });

  test.each(['wait_target', 'request_evidence', 'resume_verification'])(
    'rejects an automatic fact wait with blank %s',
    (field) => {
      const { input } = fixture(evidence);
      const reason = vi.fn();

      const result = parseHumanWait({ ...input, [field]: ' ' }, root, reason);

      expect(result).toBeNull();
      expect(reason).toHaveBeenCalledWith(`required_${field}`);
    }
  );

  test.each([
    [{ wait_kind: 'fact' }, 'fact'],
    [{}, 'response']
  ])(
    'records a manual wait with only its reason and kind %j',
    async (patch, kind) => {
      const f = fixture({ attempt_id: 'owned', ...patch });

      const result = await f.manager.submit(f.input);

      expect(result.record).toMatchObject({
        wait_kind: kind,
        reason: f.input.reason
      });
    }
  );

  test('reads a legacy ledger entry as an idempotent response wait', async () => {
    const f = fixture({ attempt_id: 'owned' });
    const submitted = await f.manager.submit(f.input);
    const ledger = path.join(dirs[dirs.length - 1], 'wait.json');
    const state = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    delete state.records[0].wait_kind;
    fs.writeFileSync(ledger, JSON.stringify(state));

    const duplicate = await f.make().submit(f.input);

    expect(duplicate.record).toMatchObject({
      request_id: submitted.record?.request_id,
      wait_kind: 'response'
    });
  });

  test.each([
    ['fresh follow-up', {}, [], true],
    ['other source', { metadata: { worker_created_from: 'other' } }, [], false],
    ['previous attempt', { created_at: '2026-12-10T00:00:00Z' }, [], false],
    ['already run', {}, [{ bead_id: 'UI-1' }], false],
    ['in progress', { status: 'in_progress' }, [], false]
  ])(
    'checks the creator authority for a %s',
    (_label, patch, history, expected) => {
      const issue = {
        id: 'UI-1',
        status: 'open',
        created_at: '2026-12-10T00:00:02Z',
        metadata: { worker_created_from: 'UI-origin' },
        ...patch
      };

      const result = matchesCreatedFollowup(
        issue,
        history,
        'UI-origin',
        Date.parse('2026-12-10T00:00:01Z')
      );

      expect(result).toBe(expected);
    }
  );

  test.each([
    { attempt_id: 'owned' },
    { session_ref: 'claude:123@local', session_pid: 23, session_start: '42' }
  ])(
    'confirms termination before lane withdrawal for owner %j',
    async (owner) => {
      const f = fixture(owner);

      const submitted = await f.manager.submit(f.input);
      const result = await f.manager.schedule(
        /** @type {any} */ (submitted.record)
      );

      expect(result).toMatchObject({
        stage: 'confirmed',
        check_date: '2026-12-13',
        check_timezone: 'Asia/Seoul',
        completed_steps: [
          'owner_pinned',
          'execution_stopped',
          'lanes_withdrawn',
          'defer_requested'
        ]
      });
      expect(f.stop.mock.invocationCallOrder[0]).toBeLessThan(
        f.withdraw.mock.invocationCallOrder[0]
      );
    }
  );

  test.each([
    ['stop', 'resolved'],
    ['stop', 'closed'],
    ['stop', 'pr'],
    ['withdraw', 'resolved'],
    ['withdraw', 'closed'],
    ['withdraw', 'pr']
  ])('preserves a %s boundary result of %s', async (boundary, change) => {
    const f = fixture({ attempt_id: 'owned' });
    const update = () => {
      if (change === 'pr') {
        f.issue.metadata.pr_url = PR_URL;
      } else {
        f.issue.status = change;
      }
    };
    if (boundary === 'stop') {
      f.stop.mockImplementation(async () => {
        update();
        return null;
      });
    } else {
      const withdraw = f.withdraw.getMockImplementation();
      f.withdraw.mockImplementation(() => {
        update();
        return withdraw?.() || null;
      });
    }

    const submitted = await f.manager.submit(f.input);
    const result = await f.manager.schedule(
      /** @type {any} */ (submitted.record)
    );

    expect(result).toMatchObject({
      stage: 'rejected',
      rejection_reason: 'bead_status_or_pr_changed'
    });
    expect(f.write).not.toHaveBeenCalled();
    if (boundary === 'stop') {
      expect(f.withdraw).not.toHaveBeenCalled();
    }
  });

  test('rejects an ownership change after stopping', async () => {
    const f = fixture({ attempt_id: 'owned' });
    f.owns.mockReturnValueOnce(true).mockReturnValue(false);

    const submitted = await f.manager.submit(f.input);
    const result = await f.manager.schedule(
      /** @type {any} */ (submitted.record)
    );

    expect(result).toMatchObject({
      stage: 'rejected',
      rejection_reason: 'execution_owner_changed',
      completed_steps: ['owner_pinned', 'execution_stopped']
    });
    expect(f.withdraw).not.toHaveBeenCalled();
  });

  test('continues a duplicate after restarting past a failed write', async () => {
    const f = fixture({ attempt_id: 'owned' });
    f.write.mockResolvedValueOnce(false);
    const submitted = await f.manager.submit(f.input);
    await f.manager.schedule(/** @type {any} */ (submitted.record));

    const restarted = f.make();
    const duplicate = await restarted.submit(f.input);
    const second = await restarted.submit({ ...f.input, request_id: 'wait-2' });
    const result = await restarted.schedule(
      /** @type {any} */ (duplicate.record)
    );

    expect(second).toMatchObject({ status: 409, request_id: 'wait-1' });
    expect(result).toMatchObject({ stage: 'confirmed' });
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.withdraw).toHaveBeenCalledTimes(1);
  });

  test('keeps the dependent blocked through the check date and revival until the prerequisite closes', async () => {
    const f = fixture({ attempt_id: 'owned', expected_date: '2026-12-11' });
    const dependent = {
      id: 'UI-2',
      status: 'open',
      title: 'Dependent',
      description: 'Follow-up',
      metadata: { route: 'quick_fix' }
    };
    let closed_at = 0;
    let generation = 0;
    const cache = createRunnableCache({
      enrichWorkflow: () => null,
      async requestSnapshot() {
        // Model the bd ready --explain input from the same persisted blocks edge
        // that was present when the manager submitted the deferral.
        const blocker_ids = f.issue.edges
          .filter((edge) => edge.kind === 'blocks' && edge.to === dependent.id)
          .map((edge) => edge.from);
        const prerequisite = { id: 'UI-1', status: f.issue.status, closed_at };
        const all = [prerequisite, dependent];
        return {
          ok: true,
          snapshot: {
            generation: ++generation,
            all,
            id_index: new Map(all.map((issue) => [issue.id, issue])),
            blocks_out: new Map([[dependent.id, blocker_ids]]),
            ready_explain: {
              blocked:
                blocker_ids.length && prerequisite.status !== 'closed'
                  ? [{ id: dependent.id, blocked_by: blocker_ids }]
                  : []
            }
          }
        };
      }
    });

    const submitted = await f.manager.submit(f.input);
    await f.manager.schedule(/** @type {any} */ (submitted.record));
    /** @type {Array<import('./runnable-cache.js').RunnableItem|undefined>} */
    const observed = [];
    for (const step of ['deferred', 'check_date', 'open', 'closed']) {
      if (step === 'check_date') {
        f.clock.now = new Date('2026-12-10T15:00:00Z');
      } else if (step === 'open') {
        await f.manager.revive(root, f.input.request_id);
      } else if (step === 'closed') {
        closed_at = f.clock.now.getTime();
        f.issue.status = 'closed';
      }
      const filled = new Promise((resolve) => {
        cache.setOnFilled(resolve);
        cache.refresh(root);
      });
      await filled;
      observed.push(
        cache
          .runnableFor(root, [], { include_unadmitted: true })
          .find((row) => row.bead_id === dependent.id)
      );
    }

    expect(observed.slice(0, 3)).toEqual(
      Array.from({ length: 3 }, () =>
        expect.objectContaining({ blocked: true, blocked_by: ['UI-1'] })
      )
    );
    expect(observed[3]).toMatchObject({
      blocked: false,
      blocked_by: [],
      release_info: { released_by: [{ id: 'UI-1', closed_at }] }
    });
  });

  test('keeps dependency edges on deferral, the check date, and revival', async () => {
    const f = fixture({ attempt_id: 'owned', expected_date: '2026-12-10' });
    const edges = structuredClone(f.issue.edges);
    const submitted = await f.manager.submit(f.input);
    await f.manager.schedule(/** @type {any} */ (submitted.record));
    expect(f.issue.edges).toEqual(edges);
    expect(f.manager.get(root, f.input.request_id)).toMatchObject({
      check_date: '2026-12-10',
      stage: 'confirmed'
    });
    expect(f.issue.edges).toEqual(edges);

    const result = await f.manager.revive(root, f.input.request_id);

    expect(result).toMatchObject({
      record: { stage: 'revived', final_status: 'open' }
    });
    expect(f.issue.edges).toEqual(edges);
    expect(f.write.mock.calls.map(([, args]) => args[0])).toEqual([
      'defer',
      'undefer'
    ]);
  });
});
