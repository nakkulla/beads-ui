import { describe, expect, test } from 'vitest';
import {
  canonicalJson,
  splitMonitorPipeline,
  splitWorkerQueue
} from '../../app/data/keyed-patch.js';
import { isMessageType } from '../../app/protocol.js';
import { providerUsageBadges } from '../../app/utils/token-usage.js';
import { crossRepoTokenTotal } from '../../app/views/monitor/usage.js';
import { assignmentChip } from '../../app/views/worker/difficulty.js';
import { buildLanes } from '../../app/views/worker/lane-model.js';
import { prWaitRowsOf } from '../../app/views/worker/pr-wait-row.js';
import {
  buildMonitorPipeline,
  buildMonitorWorkspacesState
} from './monitor-handlers.js';
import { pushKeyed, pushQueueFrames } from './push-patch.js';
import { decorateQueue } from './worker-handlers.js';

/** @import { KeyedSubscriber } from './push-patch.js' */

function fixture() {
  /** @type {any[]} */
  const frames = [];
  const socket = {
    readyState: 1,
    OPEN: 1,
    fail: false,
    /** @param {string} raw */
    send(raw) {
      if (socket.fail) {
        throw new Error('socket closed');
      }
      frames.push(JSON.parse(raw));
    }
  };
  /** @type {KeyedSubscriber} */
  const sub = { ws: /** @type {any} */ (socket), client_id: 'queue:1' };
  return { sub, socket, frames };
}

/** @param {import('../../app/data/keyed-patch.js').KeyedMap} values */
function prepare(values) {
  return {
    values,
    canonical: new Map(
      [...values].map(([key, value]) => [key, canonicalJson(value)])
    )
  };
}

/**
 * @param {KeyedSubscriber} sub
 * @param {Record<string, unknown>} queue
 */
function pushQueue(sub, queue) {
  const body = { root_dir: '/tmp/repos/a', queue };
  return pushKeyed(sub, 'worker-queue', body, prepare(splitWorkerQueue(body)));
}

describe('pushKeyed', () => {
  test('sends snapshot then patch, skips equal values, and unsets removed keys', () => {
    const { sub, frames } = fixture();

    pushQueue(sub, { revision: 1, attempts: { 'UI-1-100-1': { a: 1, b: 2 } } });
    pushQueue(sub, { revision: 2, attempts: { 'UI-1-100-1': { a: 1, b: 2 } } });
    const skipped = pushQueue(sub, {
      attempts: { 'UI-1-100-1': { b: 2, a: 1 } },
      revision: 2
    });
    pushQueue(sub, { revision: 2, attempts: {} });

    expect(skipped).toBe(false);
    expect(frames.map((frame) => [frame.type, frame.payload.seq])).toEqual([
      ['worker-queue-snapshot', 1],
      ['worker-queue-patch', 2],
      ['worker-queue-patch', 3]
    ]);
    expect(frames[0]).toMatchObject({
      id: expect.stringMatching(/^evt-\d+$/),
      ok: true,
      payload: {
        type: 'worker-queue-snapshot',
        id: 'queue:1',
        seq: 1,
        root_dir: '/tmp/repos/a',
        queue: { revision: 1 }
      }
    });
    expect(frames[1].payload).toEqual({
      type: 'worker-queue-patch',
      id: 'queue:1',
      seq: 2,
      root_dir: '/tmp/repos/a',
      set: { 'queue/revision': 2 },
      unset: []
    });
    expect(frames[2].payload).toMatchObject({
      set: {},
      unset: ['attempts/UI-1-100-1']
    });
  });

  test('retries a failed initial send at sequence one', () => {
    const { sub, socket, frames } = fixture();
    socket.fail = true;

    const failed = pushQueue(sub, { revision: 1 });

    expect(failed).toBe(false);
    expect(sub.seq).toBeUndefined();
    expect(sub.last).toBeUndefined();
    socket.fail = false;
    pushQueue(sub, { revision: 1 });
    expect(frames[0].payload.seq).toBe(1);
  });

  test('preserves the baseline and sequence when a patch send fails', () => {
    const { sub, socket, frames } = fixture();
    pushQueue(sub, { revision: 1 });
    const baseline = sub.last;
    socket.fail = true;

    const failed = pushQueue(sub, { revision: 2 });

    expect(failed).toBe(false);
    expect(sub.seq).toBe(1);
    expect(sub.last).toBe(baseline);
    socket.fail = false;
    pushQueue(sub, { revision: 2 });
    expect(frames[1].payload).toMatchObject({
      seq: 2,
      set: { 'queue/revision': 2 }
    });
  });

  test.each([0, 2, 3])(
    'preserves an unsent snapshot when socket state is %i',
    (ready_state) => {
      const { sub, socket, frames } = fixture();
      socket.readyState = ready_state;

      const sent = pushQueue(sub, { revision: 1 });

      expect(sent).toBe(false);
      expect(frames).toEqual([]);
      expect(sub.seq).toBeUndefined();
      expect(sub.last).toBeUndefined();
    }
  );

  test.each([0, 2, 3])(
    'preserves the patch baseline when socket state is %i',
    (ready_state) => {
      const { sub, socket, frames } = fixture();
      pushQueue(sub, { revision: 1 });
      const baseline = sub.last;
      socket.readyState = ready_state;

      const sent = pushQueue(sub, { revision: 2 });

      expect(sent).toBe(false);
      expect(frames).toHaveLength(1);
      expect(sub.seq).toBe(1);
      expect(sub.last).toBe(baseline);
    }
  );

  test('shares prepared maps without sharing subscriber sequences', () => {
    const first = fixture();
    const second = fixture();
    const body = { workspaces: [], workspaces_state: [] };
    const keyed = prepare(splitMonitorPipeline(body));

    pushKeyed(first.sub, 'monitor-pipeline', body, keyed);
    pushKeyed(second.sub, 'monitor-pipeline', body, keyed);

    expect(first.sub.last).toBe(second.sub.last);
    expect(first.frames[0].payload).toEqual({
      type: 'monitor-pipeline-snapshot',
      id: 'queue:1',
      seq: 1,
      ...body
    });
  });

  test('omits workspace addressing from monitor patches', () => {
    const { sub, frames } = fixture();
    const first = { workspaces: [], workspaces_state: [] };
    const next = {
      workspaces: [],
      workspaces_state: [{ root_dir: '/repo', revision: 2 }]
    };

    pushKeyed(
      sub,
      'monitor-pipeline',
      first,
      prepare(splitMonitorPipeline(first))
    );
    pushKeyed(
      sub,
      'monitor-pipeline',
      next,
      prepare(splitMonitorPipeline(next))
    );

    expect(frames[1].payload).toEqual({
      type: 'monitor-pipeline-patch',
      id: 'queue:1',
      seq: 2,
      set: {
        'state-order': ['/repo'],
        'state//repo': next.workspaces_state[0]
      },
      unset: []
    });
  });

  test('recognizes both patch message types in the protocol', () => {
    expect(isMessageType('worker-queue-patch')).toBe(true);
    expect(isMessageType('monitor-pipeline-patch')).toBe(true);
  });
});

/**
 * @param {number} revision
 * @param {number} body_size
 */
function historicalQueue(revision, body_size) {
  return {
    root_dir: '/repo',
    revision,
    queue: [],
    pr_wait: [],
    done: [{ bead_id: 'UI-1', added_at: 1000 }],
    attempts: Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `UI-1-100-${i}`,
        {
          attempt_id: `UI-1-100-${i}`,
          bead_id: 'UI-1',
          status: 'done',
          started_at: i,
          finished_at: i + 1,
          runner: 'claude',
          kind: i === 198 ? 'review_session' : 'implementation',
          origin: i === 198 ? 'auto' : undefined,
          cause_detail: { raw: 'x'.repeat(body_size) },
          difficulty: {
            source: 'auto',
            values: { impl_model: 'astra' },
            controller: {
              status: 'ready',
              selection: {
                model: 'opus',
                effort: 'high',
                controller_grade_table: {
                  source: 'server',
                  revision: 2,
                  rows_digest: 'x'.repeat(body_size)
                }
              }
            },
            settings: { unused: 'x'.repeat(body_size) }
          },
          usage: { input_tokens: 100, output_tokens: 20, total_cost_usd: 1 }
        }
      ])
    )
  };
}

/**
 * @param {'worker-queue'|'monitor-pipeline'} channel
 * @param {{ root_dir: string } & Record<string, unknown>} queue
 */
function bodyOf(channel, queue) {
  return channel === 'worker-queue'
    ? { root_dir: queue.root_dir, queue }
    : { workspaces: [queue], workspaces_state: [] };
}

test.each(/** @type {const} */ (['worker-queue', 'monitor-pipeline']))(
  'W5 carries only public direct waits through %s updates and withdrawal',
  (channel) => {
    const root_dir = '/tmp/example/direct-wait';
    const bead_id = 'UI-1';
    const position = { lane: 'parallel', index: 0 };
    const full = fixture();
    const summary = fixture();
    summary.sub.summary = true;
    const private_fields = {
      session_id: 'private-session',
      original_session_id: 'private-original',
      round: 974635,
      reservation_id: 'private-reservation',
      request_id: 'private-request',
      evidence: { path: '/private-evidence' },
      account: 'private-account'
    };
    const reasons = [{ bead_id, code: 'relay_unconfirmed' }];

    for (const state of ['waiting', 'input', 'cancelled']) {
      const queue = decorateQueue(root_dir, {
        revision: 1,
        attempts: {},
        exec_defaults: {},
        queue:
          state === 'cancelled'
            ? [{ bead_id: 'UI-2' }]
            : [{ bead_id }, { bead_id: 'UI-2' }],
        serial_lanes: [],
        pr_wait: [],
        done: [],
        direct_prerequisites: {
          [bead_id]: {
            ...private_fields,
            bead_id,
            seat: position,
            state,
            reasons: state === 'input' ? reasons : []
          }
        }
      });
      const body =
        channel === 'worker-queue'
          ? { root_dir, queue }
          : {
              workspaces: buildMonitorPipeline({
                listWorkspaces: () => [{ path: root_dir }],
                listHidden: () => [],
                snapshotFor: () => queue,
                runnableFor: () => [],
                sessionActiveFor: () => [],
                deferredFor: () => [],
                titleCache: () => null
              }),
              workspaces_state: []
            };
      pushQueueFrames([full.sub, summary.sub], channel, body);
    }

    const prefix = channel === 'worker-queue' ? 'queue' : `ws/${root_dir}`;
    for (const { frames } of [full, summary]) {
      const first = frames[0].payload;
      expect((first.queue ?? first.workspaces[0]).direct_prerequisites).toEqual(
        [{ bead_id, position, state: 'waiting', prerequisite_reasons: [] }]
      );
      expect(frames[1].payload.set[`${prefix}/direct_prerequisites`]).toEqual([
        { bead_id, position, state: 'input', prerequisite_reasons: reasons }
      ]);
      expect(frames[2].payload.set[`${prefix}/direct_prerequisites`]).toEqual(
        []
      );
      expect(JSON.stringify(frames)).not.toMatch(/private-|"round":974635/);
    }
  }
);

test('W5 counts a direct seat once as waiting despite overlapping execution records', () => {
  const bead_id = 'UI-1';
  const snapshot = {
    queue: [{ bead_id }],
    direct_prerequisites: [
      {
        bead_id,
        position: { lane: 'parallel', index: 0 },
        state: 'waiting',
        prerequisite_reasons: []
      }
    ],
    attempts: {
      old: { bead_id, attempt_id: 'old', status: 'running', started_at: 1 }
    },
    pr_wait: [{ bead_id }]
  };

  const [workspace] = buildMonitorWorkspacesState({
    listWorkspaces: () => [{ path: '/tmp/example/direct-wait' }],
    listHidden: () => [],
    snapshotFor: () => snapshot,
    issuePrefixFor: () => null,
    sessionDefaultsFor: () => ({ values: {}, warnings: [] }),
    workspaceAccountsFor: () => null,
    runnerCatalog: () => ({}),
    runnableFor: () => [],
    sessionActiveFor: () => [{ bead_id }]
  });

  expect(workspace.counts).toEqual({
    running: 0,
    session_active: 0,
    queue: 1,
    pr_wait: 0,
    runnable: 0
  });
});

test.each(/** @type {const} */ (['worker-queue', 'monitor-pipeline']))(
  'tracks the current quick_fix deployment across %s summary frames',
  (channel) => {
    const { sub, frames } = fixture();
    sub.summary = true;
    const attempt = {
      attempt_id: 'a',
      bead_id: 'b',
      kind: 'implementation',
      status: 'waiting',
      cause: 'landing_deploy_wait',
      quickfix_lane: true
    };
    const first = { id: 'd', state: 'running', invocation: 'one' };
    const next = { ...first, invocation: 'two' };

    for (const quickfix_deploy of [first, next, undefined]) {
      pushQueueFrames(
        [sub],
        channel,
        bodyOf(channel, {
          root_dir: '/repo',
          attempts: { a: { ...attempt, quickfix_deploy } }
        })
      );
    }

    const snapshot = frames[0].payload;
    const queue = snapshot.queue ?? snapshot.workspaces[0];
    expect(queue.attempts.a.quickfix_deploy).toEqual(first);
    const key =
      channel === 'worker-queue' ? 'attempts/a' : 'ws//repo/attempts/a';
    expect(frames[1].payload.set[key].quickfix_deploy).toEqual(next);
    expect(frames[2].payload.set[key]).not.toHaveProperty('quickfix_deploy');
  }
);

test.each(/** @type {const} */ (['worker-queue', 'monitor-pipeline']))(
  'keeps historical body size out of %s summary snapshots and patches',
  (channel) => {
    const legacy = fixture();
    const small = fixture();
    const large = fixture();
    small.sub.summary = true;
    large.sub.summary = true;

    pushQueueFrames(
      [legacy.sub, small.sub],
      channel,
      bodyOf(channel, historicalQueue(1, 16))
    );
    pushQueueFrames(
      [large.sub],
      channel,
      bodyOf(channel, historicalQueue(1, 1024))
    );
    pushQueueFrames(
      [legacy.sub, small.sub],
      channel,
      bodyOf(channel, historicalQueue(2, 32))
    );
    pushQueueFrames(
      [large.sub],
      channel,
      bodyOf(channel, historicalQueue(2, 2048))
    );

    expect(large.frames.map((frame) => frame.payload)).toEqual(
      small.frames.map((frame) => frame.payload)
    );
    for (const i of [0, 1]) {
      expect(
        Buffer.byteLength(JSON.stringify(legacy.frames[i].payload))
      ).toBeGreaterThan(
        Buffer.byteLength(JSON.stringify(small.frames[i].payload))
      );
    }
  }
);

test.each(/** @type {const} */ (['worker-queue', 'monitor-pipeline']))(
  'preserves %s card lanes, actions, and usage in the first summary frame',
  (channel) => {
    const legacy = fixture();
    const summary = fixture();
    summary.sub.summary = true;
    const queue = historicalQueue(1, 16);
    const pr_url = 'https://github.com/nakkulla/beads-ui/pull/9';
    const discord_delivery = {
      state: 'unknown',
      url: 'https://discord.com/channels/123/456'
    };
    /** @type {{ bead_id: string, status: string, facts?: Record<string, any> }[]} */
    const active = [
      {
        bead_id: 'UI-2',
        status: 'running',
        facts: {
          session_id: 'sid-2',
          exec: 'session',
          continuity: { phase: 'waiting', slot: false, reason: 'prerequisite' },
          discord_delivery,
          hub_handoff_accounts: ['b@example.com'],
          session_unconfirmed: true,
          auto_resume_kind: 'provider_wait',
          account_switched_from: 'a@example.com',
          claude_account: 'b@example.com',
          difficulty: { status: 'rated', grade: 'simple', source: 'auto' }
        }
      },
      {
        bead_id: 'UI-3',
        status: 'paused',
        facts: {
          session_id: 'sid-3',
          exec: 'session',
          continuity: { phase: 'paused', slot: false }
        }
      },
      {
        bead_id: 'UI-4',
        status: 'failed',
        facts: {
          restored_window: 'blocked',
          restored_window_reason: 'question_pending'
        }
      },
      {
        bead_id: 'UI-9',
        status: 'running',
        facts: {
          runner: 'codex',
          hub_unconfirmed: true,
          result_unconfirmed_notified: true,
          verify_repair: true,
          pr_url
        }
      }
    ];
    const pr_wait = [{ bead_id: 'UI-5' }, { bead_id: 'UI-6' }];
    const entries = [
      ...active,
      ...pr_wait.map(({ bead_id }) => ({
        bead_id,
        status: 'done',
        facts: {
          discord_delivery,
          difficulty: {
            source: 'manual',
            values: { impl_model: 'astra' },
            controller: {
              status: 'ready',
              selection: { model: 'astra', effort: 'medium' }
            }
          }
        }
      }))
    ];
    const snapshot = {
      ...queue,
      queue: [{ bead_id: 'UI-7' }, { bead_id: 'UI-8' }],
      pr_wait,
      verify_repairs: {
        [pr_url]: {
          bead_id: 'UI-9',
          reservation: {
            attempt_id: 'UI-9-impl',
            hold: { operation_id: 'op-9', summary: '시험 2건 실패' }
          }
        }
      },
      attempts: {
        ...queue.attempts,
        ...Object.fromEntries(
          entries.map(({ bead_id, status, facts }, i) => [
            `${bead_id}-impl`,
            {
              attempt_id: `${bead_id}-impl`,
              bead_id,
              kind: 'implementation',
              status,
              started_at: i + 300,
              runner: 'claude',
              usage: {
                input_tokens: 10 + i,
                output_tokens: 2,
                total_cost_usd: 1
              },
              ...facts
            }
          ])
        )
      }
    };
    /** @param {import('../../app/views/worker/lane-model.js').LaneItem} card */
    const laneCard = ({ usage, ...card }) => ({
      ...card,
      usage_badges: providerUsageBadges(usage ?? null)
    });
    /** @param {any} frame */
    const cardsOf = ({ payload }) => {
      const workspace =
        channel === 'worker-queue' ? payload.queue : payload.workspaces[0];
      const model = buildLanes([workspace], payload.workspaces_state);
      const root_dir = workspace.root_dir;
      const rows = prWaitRowsOf({
        root_dir,
        queue: workspace,
        model,
        group: model.groups_by_root.get(root_dir) ?? null,
        isPending: () => false,
        dependencyChipsOf: () => null
      });
      return {
        running: model.running.map(laneCard),
        queue: model.queue.map(laneCard),
        pr_wait: rows.map((row) => ({
          id: row.id,
          title: row.title,
          status: row.completion_badge,
          merge: row.merge_action,
          cancel: row.cancel_action,
          shelve: row.shelve_action,
          discord: row.discord_delivery,
          usage_badges: providerUsageBadges(row.usage)
        })),
        assignments: [...model.done, ...model.pr_wait].map((item) => ({
          id: item.id,
          model: item.difficulty?.controller?.selection?.model,
          chip: assignmentChip(item),
          values: item.difficulty?.values
        })),
        done: model.done.map((item) => ({
          ...laneCard(item),
          difficulty: item.difficulty?.source
        })),
        total: crossRepoTokenTotal(model.done)
      };
    };

    pushQueueFrames(
      [legacy.sub, summary.sub],
      channel,
      bodyOf(channel, snapshot)
    );
    const expected = cardsOf(legacy.frames[0]);
    const actual = cardsOf(summary.frames[0]);

    expect(expected.running.map((card) => card.run_state).sort()).toEqual([
      'failed',
      'paused',
      'running',
      'running'
    ]);
    expect(expected.queue.map((card) => card.id)).toEqual(['UI-7', 'UI-8']);
    expect(expected.pr_wait.map((card) => card.id)).toEqual(['UI-5', 'UI-6']);
    expect(expected.pr_wait[0].usage_badges).not.toHaveLength(0);
    expect(expected.assignments.map((item) => item.model)).toEqual([
      'opus',
      'astra',
      'astra'
    ]);
    expect(actual).toEqual(expected);
  }
);

test.each(/** @type {const} */ (['worker-queue', 'monitor-pipeline']))(
  'keeps pause failure and conflict ownership in the running %s summary',
  (channel) => {
    const { sub, frames } = fixture();
    sub.summary = true;
    const facts = {
      control: { kind: 'pause', phase: 'failed' },
      external_conflict: true
    };

    pushQueueFrames(
      [sub],
      channel,
      bodyOf(channel, {
        root_dir: '/repo',
        attempts: {
          a: { attempt_id: 'a', bead_id: 'b', status: 'running', ...facts }
        }
      })
    );

    const { queue, workspaces } = frames[0].payload;
    expect((queue ?? workspaces[0]).attempts.a).toMatchObject(facts);
  }
);
