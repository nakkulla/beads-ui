import { render } from 'lit-html';
import { describe, expect, test } from 'vitest';
import { judgeWaitReasons } from '../../../server/worker/wait-judgment.js';
import { createMonitorPipelineStore } from '../../data/monitor-pipeline-store.js';
import { createWorkerQueueStore } from '../../data/worker-queue-store.js';
import {
  activeAttemptStates,
  activeBeadIds
} from '../../utils/active-attempts.js';
import { formatClockLocal } from '../../utils/relative-time.js';
import { normalizeCandidateSort } from './candidate-sort.js';
import {
  BEAD_ATTRIBUTE_KEYS,
  CANDIDATE_FILTER_DEFAULT,
  MIN_SLOTS,
  activeByBead,
  beadAttributeFields,
  buildLanes,
  lastImplementationStatus,
  latestTerminalAttempt,
  prWaitLaneOriginFields,
  routeChipValue,
  runningLaneBeadIds,
  validTime
} from './lane-model.js';
import {
  candidateCard,
  miniRow,
  queueRowOps,
  setChipPresetContext
} from './lanes.js';
import { runningTile, runningTileInput } from './running-grid.js';
import { createWorkspaceAdapter } from './workspace-adapter.js';

const WS_A = '/tmp/example/repo-a';
const WS_B = '/tmp/example/repo-b';

describe('recorded lane origin (UI-us7l)', () => {
  test.each([
    ['running', null, false, 1],
    ['running', 's1', false, 0],
    ['running', undefined, false, 0],
    ['paused', null, false, 0],
    ['failed', null, false, 0],
    ['running', null, true, 0]
  ])(
    'projects %s origin=%s non_occupying=%s into parallel occupants',
    (status, serial_lane_id, review, expected) => {
      const lanes = buildLanes(
        [
          workspace({
            attempts: {
              live: {
                attempt_id: 'live',
                bead_id: 'A-1',
                status,
                started_at: 2,
                ...(serial_lane_id === undefined ? {} : { serial_lane_id }),
                ...(review ? { kind: 'review_session' } : {})
              }
            }
          })
        ],
        [state()]
      );

      expect(lanes.groups_by_root.get(WS_A)?.parallel_occupants).toHaveLength(
        expected
      );
    }
  );

  test('prefers the durable PR wait entry lane over the last implementation attempt', () => {
    const last_impl_by_bead = new Map([
      ['A-1', { attempt_id: 'impl', bead_id: 'A-1', serial_lane_id: null }]
    ]);

    const with_entry_lane = prWaitLaneOriginFields(
      { bead_id: 'A-1', serial_lane_id: 's2' },
      last_impl_by_bead
    );
    const without_entry_lane = prWaitLaneOriginFields(
      { bead_id: 'A-1' },
      last_impl_by_bead
    );
    const external = prWaitLaneOriginFields(
      { bead_id: 'A-1', serial_lane_id: 's2', external: true },
      last_impl_by_bead
    );

    expect(with_entry_lane).toEqual({
      lane_origin: { kind: 'serial', index: 2 }
    });
    expect(without_entry_lane).toEqual({ lane_origin: { kind: 'parallel' } });
    expect(external).toEqual({});
  });

  test.each([
    ['s1', { kind: 'serial', index: 1 }],
    ['s5', { kind: 'serial', index: 5 }],
    [null, { kind: 'parallel' }],
    ['s6', undefined],
    [undefined, undefined]
  ])(
    'reads the live attempt origin %s after dispatch removes queue membership',
    (serial_lane_id, expected) => {
      const lanes = buildLanes(
        [
          workspace({
            attempts: {
              old: {
                attempt_id: 'old',
                bead_id: 'A-1',
                status: 'completed',
                started_at: 1,
                serial_lane_id: 's3'
              },
              live: {
                attempt_id: 'live',
                bead_id: 'A-1',
                status: 'running',
                started_at: 2,
                ...(serial_lane_id === undefined ? {} : { serial_lane_id })
              }
            }
          })
        ],
        [state()]
      );

      expect(lanes.running[0].lane_origin).toEqual(expected);
      expect(Object.hasOwn(lanes.running[0], 'lane_origin')).toBe(
        expected !== undefined
      );
      expect(Object.hasOwn(lanes.running[0], 'serial_lane_id')).toBe(false);
    }
  );

  test('omits origin when the live attempt cannot be looked up by id', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            legacy: { bead_id: 'A-1', status: 'running', serial_lane_id: null }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running).toHaveLength(1);
    expect(Object.hasOwn(lanes.running[0], 'lane_origin')).toBe(false);
  });

  test.each([
    [{ serial_lane_id: 's2' }, { kind: 'serial', index: 2 }],
    [{ serial_lane_id: null }, { kind: 'parallel' }],
    [{}, { kind: 'serial', index: 4 }],
    [{ serial_lane_id: 'invalid' }, undefined],
    [{ external: true, serial_lane_id: 's2' }, undefined]
  ])(
    'prefers durable PR origin and falls back only when its key is absent (%j)',
    (entry, expected) => {
      const lanes = buildLanes(
        [
          workspace({
            pr_wait: [{ bead_id: 'A-1', ...entry }],
            attempts: {
              newer: {
                attempt_id: 'newer',
                bead_id: 'A-1',
                kind: 'implementation',
                status: 'completed',
                started_at: 2,
                serial_lane_id: 's4'
              },
              older: {
                attempt_id: 'older',
                bead_id: 'A-1',
                status: 'completed',
                started_at: 1,
                serial_lane_id: 's1'
              },
              review: {
                attempt_id: 'review',
                bead_id: 'A-1',
                kind: 'review_session',
                status: 'completed',
                started_at: 3,
                serial_lane_id: null
              }
            }
          })
        ],
        [state()]
      );

      expect(lanes.pr_wait[0].lane_origin).toEqual(expected);
      expect(Object.hasOwn(lanes.pr_wait[0], 'lane_origin')).toBe(
        expected !== undefined
      );
    }
  );

  test.each([
    {},
    { legacy: { attempt_id: 'legacy', bead_id: 'A-1', status: 'completed' } }
  ])('omits PR origin without recorded dispatch material (%j)', (attempts) => {
    const lanes = buildLanes(
      [workspace({ pr_wait: [{ bead_id: 'A-1' }], attempts })],
      [state()]
    );

    expect(Object.hasOwn(lanes.pr_wait[0], 'lane_origin')).toBe(false);
  });

  test('leaves waiting rows without an origin even with previous attempts', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          attempts: {
            old: {
              attempt_id: 'old',
              bead_id: 'A-1',
              status: 'completed',
              serial_lane_id: 's1'
            }
          }
        })
      ],
      [state()]
    );

    expect(Object.hasOwn(lanes.queue[0], 'lane_origin')).toBe(false);
  });
});

test.each([false, true])(
  'reads the latest occupancy status regardless of snapshot order (reverse=%s)',
  (reverse) => {
    const rows = [
      [
        'new',
        { attempt_id: 'new', bead_id: 'A-1', status: 'failed', started_at: 200 }
      ],
      [
        'old',
        {
          attempt_id: 'old',
          bead_id: 'A-1',
          status: 'discarded',
          started_at: 100
        }
      ]
    ];

    const status = lastImplementationStatus(
      Object.fromEntries(reverse ? rows.reverse() : rows),
      'A-1'
    );

    expect(status).toBe('failed');
  }
);

/**
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function workspace(patch = {}) {
  return {
    root_dir: WS_A,
    name: 'repo-a',
    revision: 3,
    queue: [],
    serial_lanes: [],
    pr_wait: [],
    done: [],
    runnable: [],
    attempts: {},
    pr_observations: {},
    bead_titles: {},
    ...patch
  };
}

/**
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function state(patch = {}) {
  return {
    root_dir: WS_A,
    name: 'repo-a',
    auto_advance: false,
    auto_merge: false,
    slots: 1,
    revision: 3,
    issue_prefix: 'A',
    ...patch
  };
}

describe('W5 direct prerequisite waits', () => {
  const bead_id = 'A-1';
  const entry = { bead_id, added_at: 10 };
  const wait = {
    bead_id,
    position: { lane: 'parallel', index: 0 },
    state: 'waiting',
    prerequisite_reasons: [
      { bead_id: 'A-2', code: 'not_closed' },
      { bead_id: 'B-3', code: 'not_deployed' },
      { bead_id: 'B-4', code: 'not_landed' },
      { bead_id: 'B-5', code: 'not_deployed' }
    ]
  };

  test('shows one waiting row in both tabs despite stale running, session and PR records', () => {
    const snapshot = workspace({
      queue: [entry],
      direct_prerequisites: [wait],
      attempts: {
        old: { bead_id, attempt_id: 'old', status: 'running', started_at: 1 }
      },
      session_active: [{ bead_id }],
      pr_wait: [{ bead_id }]
    });
    const queue_store = createWorkerQueueStore();
    queue_store.setSnapshot({ root_dir: WS_A, queue: snapshot });
    const pipeline = createMonitorPipelineStore();
    pipeline.set([snapshot], [state()]);
    const adapter = createWorkspaceAdapter({
      queueStore: queue_store,
      getWorkspacePath: () => WS_A
    });

    const input = adapter.read({
      candidate_sort: normalizeCandidateSort(null)
    });
    const worker = buildLanes(input.workspaces, input.workspaces_state);
    const monitor = buildLanes(pipeline.get(), pipeline.getWorkspacesState());
    adapter.destroy();

    expect(queue_store.get()?.pr_wait).toEqual([]);
    expect(pipeline.get()?.[0].pr_wait).toEqual([]);
    for (const model of [worker, monitor]) {
      expect(model.running).toHaveLength(0);
      expect(model.pr_wait).toHaveLength(0);
      expect(model.queue).toHaveLength(1);
      expect(model.queue[0]).toMatchObject({
        id: bead_id,
        lane: 'queue',
        draggable: true
      });
      expect(model.queue[0].reason).toContain('선행 대기 · A-2');
      expect(model.queue[0].reason).toContain('반영 대기 · B-4');
      expect(model.queue[0].reason).toContain('배포 대기 · B-3, B-5');
    }
    expect(worker.queue[0].reason).toBe(monitor.queue[0].reason);
  });

  test('shows the new blocker after delivery instead of the claim prompt', () => {
    const snapshot = workspace({
      queue: [entry],
      direct_prerequisites: [
        {
          ...wait,
          state: 'delivered',
          prerequisite_reasons: [{ bead_id: 'B-3', code: 'not_deployed' }]
        }
      ]
    });

    const item = buildLanes([snapshot], [state()]).queue[0];

    expect(item.reason).toBe('배포 대기 · B-3');
  });

  test('keeps the original Telegram wait on the serial row without offering a launch', () => {
    const snapshot = workspace({
      serial_lanes: [{ id: 's1', entries: [entry] }],
      admission: { [bead_id]: { reason: 'old_refusal' } },
      attempts: {
        old: {
          bead_id,
          attempt_id: 'old',
          status: 'done',
          started_at: 1,
          restored_window_reason: 'user_typing'
        }
      },
      direct_prerequisites: [
        {
          bead_id,
          position: { lane: 's1', index: 0 },
          state: 'input',
          prerequisite_reasons: [{ bead_id, code: 'relay_unconfirmed' }]
        }
      ]
    });
    const host = document.createElement('div');

    const item = buildLanes([snapshot], [state()]).queue[0];
    render(miniRow(item, { actions: queueRowOps(item) }), host);

    expect(host.querySelector('.worker-mini__reason')?.textContent).toMatch(
      /Telegram.*입력.*보류/
    );
    expect(host.textContent).not.toMatch(
      /relay_unconfirmed|old_refusal|작성 중/
    );
    expect(host.querySelector('[data-action="queue-start-now"]')).toBeNull();
    expect(host.querySelector('[data-action="queue-remove"]')).not.toBeNull();
  });

  test.each([
    { reasons: wait.prerequisite_reasons.slice(0, 1), expected: '' },
    {
      reasons: wait.prerequisite_reasons.slice(0, 2),
      expected: '배포 대기 · B-3'
    }
  ])(
    'leaves open prerequisites to the badge and chips while retaining "$expected"',
    ({ reasons, expected }) => {
      const snapshot = workspace({
        queue: [entry],
        direct_prerequisites: [{ ...wait, prerequisite_reasons: reasons }],
        bead_blocked_by: { [bead_id]: ['A-2'] },
        wait_reasons: [
          {
            kind: 'prerequisite',
            subject: { root_dir: WS_A, bead_id },
            headline: '',
            verdict: 'normal',
            targets: [{ id: 'A-2', kind: 'issue' }],
            actions: []
          }
        ]
      });

      const item = buildLanes([snapshot], [state()]).queue[0];

      expect(item.wait_reasons?.[0].kind).toBe('prerequisite');
      expect(item.blocked_by).toEqual(['A-2']);
      expect(item.reason).toBe(expected);
    }
  );

  test('restores the retained PR when a patch withdraws the direct wait', () => {
    const store = createWorkerQueueStore();
    const pr_wait = [{ bead_id }, { bead_id: 'A-7' }];
    store.setSnapshot({
      root_dir: WS_A,
      queue: workspace({
        queue: [entry],
        direct_prerequisites: [wait],
        pr_wait
      })
    });
    const during = store.get()?.pr_wait;

    store.applyPatch({
      seq: 2,
      set: { 'queue/direct_prerequisites': [], 'queue/queue': [] },
      unset: []
    });

    expect(during).toEqual([{ bead_id: 'A-7' }]);
    expect(store.get()?.pr_wait).toEqual(pr_wait);
  });

  test('drops the direct reason on the first patch that withdraws the wait', () => {
    const store = createWorkerQueueStore();
    store.setSnapshot({
      root_dir: WS_A,
      queue: workspace({ queue: [entry], direct_prerequisites: [wait] })
    });
    const before = buildLanes([workspace(store.get() || {})], [state()]);

    store.applyPatch({
      seq: 2,
      set: { 'queue/direct_prerequisites': [] },
      unset: []
    });
    const after = buildLanes([workspace(store.get() || {})], [state()]);

    expect(before.queue[0].reason).toContain('배포 대기');
    expect(after.queue[0].reason).toBe('');
    expect(after.queue[0].direct_prerequisite).toBeUndefined();
  });
});

test('attaches prerequisite judgments to the second serial entry without admission', () => {
  const reason = {
    kind: 'prerequisite_foreign',
    subject: { root_dir: WS_A, bead_id: 'A-2' },
    headline: 'other/B-1 완료 대기',
    release: '자동 복귀',
    verdict: 'normal',
    targets: [{ id: 'B-1', kind: 'issue' }],
    actions: []
  };

  const lanes = buildLanes(
    [
      workspace({
        serial_lanes: [
          { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
        ],
        wait_reasons: [reason]
      })
    ],
    [state()]
  );

  const second = lanes.queue_groups[0].sublanes.serial[0].items[1];
  expect(second.id).toBe('A-2');
  expect(second.seq).toBe(2);
  expect(second.draggable).toBe(true);
  expect(second.badges).not.toContain('⛓ 선행 대기');
  expect(second.wait_reasons).toEqual([reason]);
  expect(lanes.queue.map((item) => item.id)).toEqual(['A-1', 'A-2']);
});

test('marks a waiting row manual_only without a gate when auto_advance is off (UI-3pu9 §4.1)', () => {
  const lanes = buildLanes(
    [workspace({ queue: [{ bead_id: 'A-1' }] })],
    [state({ auto_advance: false })]
  );

  const item = lanes.queue[0];
  expect(item.manual_only).toBe(true);
  expect(item.gate).toBeUndefined();
});

test('marks serial waiting rows manual_only as well (UI-3pu9 §4.1)', () => {
  const lanes = buildLanes(
    [
      workspace({
        serial_lanes: [
          { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
        ]
      })
    ],
    [state({ auto_advance: false })]
  );

  expect(lanes.queue.map((item) => item.manual_only)).toEqual([true, true]);
});

test('leaves manual_only false when auto_advance is on (UI-3pu9 §4.1)', () => {
  const lanes = buildLanes(
    [workspace({ queue: [{ bead_id: 'A-1' }] })],
    [state({ auto_advance: true })]
  );

  expect(lanes.queue[0].manual_only).toBe(false);
});

test('leaves manual_only false when auto_advance is absent (UI-3pu9 §4.1)', () => {
  const lanes = buildLanes(
    [workspace({ queue: [{ bead_id: 'A-1' }] })],
    [state({ auto_advance: undefined })]
  );

  expect(lanes.queue[0].manual_only).toBe(false);
});

test('ignores a retired queue hold while auto advance is off', () => {
  const lanes = buildLanes(
    [
      workspace({
        queue: [{ bead_id: 'A-1' }],
        hold: {
          kind: 'systemic',
          cause: 'verify_failed',
          since: 10,
          bead_ids: ['A-1']
        }
      })
    ],
    [state({ auto_advance: false })]
  );

  expect(lanes.queue[0].gate).toBeUndefined();
  expect(lanes.queue[0].manual_only).toBe(true);
});

test.each(['runnable', 'pr_wait', 'done', 'running'])(
  'excludes prerequisite judgments from %s items',
  (lane) => {
    const reason = {
      kind: 'prerequisite',
      subject: { root_dir: WS_A, bead_id: 'A-1' },
      headline: '선행 대기',
      targets: []
    };
    const patch =
      lane === 'running'
        ? {
            attempts: {
              a: {
                bead_id: 'A-1',
                attempt_id: 'a',
                status: 'running',
                started_at: 100
              }
            }
          }
        : {
            [lane]: [{ bead_id: 'A-1', title: 'issue', added_at: Date.now() }]
          };

    const lanes = buildLanes(
      [workspace({ ...patch, wait_reasons: [reason] })],
      [state()],
      { candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, show_blocked: true } }
    );

    const items = /** @type {any} */ (lanes)[lane];
    expect(items).toHaveLength(1);
    expect(items[0].wait_reasons || []).toEqual([]);
    expect(items[0].badges || []).not.toContain('⛓ 선행 대기');
  }
);

/**
 * @param {string} id
 * @param {Partial<Record<string, any>>} [patch]
 */
function runnable(id, patch = {}) {
  return { bead_id: id, title: `title ${id}`, ...patch };
}

describe('Worker inspection shelf (UI-81vb)', () => {
  const input = workspace({
    runnable: [
      runnable('A-1'),
      runnable('A-2', {
        hygiene_kind: 'future_kind',
        updated_at: 1,
        blocked: true,
        issue_type: 'task',
        priority: 3,
        labels: ['hygiene']
      }),
      runnable('A-3', { hygiene_kind: 'jev_bind', updated_at: 2 })
    ]
  });

  test('separates hygiene from the ordinary candidate population', () => {
    const lanes = buildLanes([input], null, { hygiene_shelf: true });

    expect(lanes.runnable_all.map((item) => item.id)).toEqual(['A-1']);
    expect(lanes.hygiene.map((item) => item.id)).toEqual(['A-3', 'A-2']);
  });

  test('preserves Monitor candidates without a shelf option', () => {
    const lanes = buildLanes([input]);

    expect(lanes.runnable).toHaveLength(3);
    expect(lanes.hygiene).toEqual([]);
  });

  test.each([{ priorities: [1] }, { type: 'bug' }, { labels: ['other'] }])(
    'filters the shelf without counting it as hidden: %j',
    (filter) => {
      const lanes = buildLanes([input], null, {
        hygiene_shelf: true,
        candidate_filter: {
          show_blocked: true,
          readiness: 'all',
          routes: [],
          ...filter
        }
      });

      expect(lanes.hygiene.map((item) => item.id)).not.toContain('A-2');
      expect(lanes.hygiene_all).toHaveLength(2);
      expect(lanes.runnable_hidden.priority).toBe(0);
      expect(lanes.runnable_hidden.type).toBe(0);
      // A-1 has a known empty label set; only it contributes to this count.
      expect(lanes.runnable_hidden.label).toBe('labels' in filter ? 1 : 0);
    }
  );

  test('keeps the shelf visible through readiness, route and blocked filters', () => {
    const lanes = buildLanes([input], null, {
      hygiene_shelf: true,
      candidate_filter: {
        show_blocked: false,
        readiness: 'not_ready',
        routes: ['quick_fix']
      }
    });

    expect(lanes.hygiene).toHaveLength(2);
    expect(lanes.runnable_hidden.blocked).toBe(0);
  });

  test('leaves an already queued hygiene bead in its queue', () => {
    const lanes = buildLanes(
      [{ ...input, queue: [{ bead_id: 'A-2' }] }],
      null,
      { hygiene_shelf: true }
    );

    expect(lanes.queue.map((item) => item.id)).toContain('A-2');
    expect(lanes.hygiene_all.map((item) => item.id)).not.toContain('A-2');
  });
});

/**
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function externalWait(patch = {}) {
  return {
    wait_id: 'w-0123456789ab',
    root_dir: WS_A,
    bead_id: 'A-1',
    owner_kind: 'worker',
    stage: 'detached',
    budget: { turns_total: 3, turns_used: 3 },
    registered_at: '2026-09-21T00:00:00Z',
    next_observation_at: '2026-09-21T03:14:00Z',
    error_count: 0,
    last_error: null,
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '42',
        submitted_at: '2026-09-21T00:00:00Z',
        log_path: '/logs/job.log',
        state: 'RUNNING',
        observed_at: '2026-09-21T03:12:00Z',
        terminal: null
      }
    ],
    completion: null,
    resume: null,
    ...patch
  };
}

/**
 * @param {string} [action_id]
 * @returns {Record<string, any>}
 */
function staleAdmission(action_id = 'stale-action') {
  return {
    'A-1': {
      reason: 'worktree_stale_work',
      stale_work: { action_id }
    }
  };
}

describe('monitor lane exclusive priority (UI-qrfo §8)', () => {
  test('keeps a running bead out of the waiting lane it still occupies', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 10
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running.map((r) => r.id)).toEqual(['A-1']);
    expect(lanes.queue.map((r) => r.id)).toEqual(['A-2']);
  });

  test('keeps a pr_wait bead out of the runnable lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          runnable: [runnable('A-1')]
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait.map((r) => r.id)).toEqual(['A-1']);
    expect(lanes.runnable).toHaveLength(0);
  });

  test('carries the repo coordinate and its own CAS revision on every item', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1' }] })],
      [state({ revision: 9 })]
    );

    expect(lanes.queue[0].root_dir).toBe(WS_A);
    expect(lanes.queue[0].workspace_name).toBe('repo-a');
    expect(lanes.queue[0].expected_revision).toBe(9);
  });
});

describe('external wait projection', () => {
  test('attaches the record to the consumer candidate without adding a lane', () => {
    const record = externalWait();
    const lanes = buildLanes(
      [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'consumer', admitted: true }],
          external_waits: [record]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].external_wait).toEqual(record);
    expect(lanes.queue).toHaveLength(0);
    expect(lanes).not.toHaveProperty('external_waits');
    expect(lanes.runnable[0].dependency_chips?.predecessors || []).toEqual([]);
  });

  test.each(['done', 'stopped', 'resumed'])(
    'omits terminal records at %s',
    (stage) => {
      const lanes = buildLanes(
        [
          workspace({
            runnable: [{ bead_id: 'A-1', title: 'consumer', admitted: true }],
            external_waits: [externalWait({ stage })]
          })
        ],
        [state()]
      );

      expect(lanes.runnable[0].external_wait).toBeUndefined();
    }
  );

  test('stands a session-owned wait as a running session tile (UI-l48z §4.1)', () => {
    const record = externalWait({ owner_kind: 'session' });
    const lanes = buildLanes(
      [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'consumer', admitted: true }],
          session_active: [{ bead_id: 'A-1', status: 'open', updated_at: 5 }],
          external_waits: [record]
        })
      ],
      [state()]
    );

    expect(lanes.running).toHaveLength(1);
    expect(lanes.running[0]).toMatchObject({
      id: 'A-1',
      kind: 'session',
      status: 'open',
      external_wait: record
    });
  });

  test('drops the session-owned wait bead from the candidate lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'consumer', admitted: true }],
          session_active: [{ bead_id: 'A-1', status: 'open' }],
          external_waits: [externalWait({ owner_kind: 'session' })]
        })
      ],
      [state()]
    );

    expect(lanes.runnable).toHaveLength(0);
  });

  test('gives a session-owned wait tile no elapsed clock', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            {
              bead_id: 'A-1',
              status: 'open',
              started_at: 3,
              updated_at: 5
            }
          ],
          external_waits: [externalWait({ owner_kind: 'session' })]
        })
      ],
      [state()]
    );

    expect(lanes.running[0].started_at).toBeUndefined();
    expect(lanes.running[0].updated_at).toBeUndefined();
  });

  test('keeps a worker-owned wait as the one held attempt tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            a: {
              attempt_id: 'a',
              bead_id: 'A-1',
              status: 'waiting',
              started_at: 1
            }
          },
          session_active: [{ bead_id: 'A-1', status: 'open' }],
          external_waits: [externalWait()]
        })
      ],
      [state()]
    );

    expect(lanes.running).toHaveLength(1);
    expect(lanes.running[0].kind).toBeUndefined();
  });

  test('keeps equal Bead identifiers isolated by workspace', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          external_waits: [externalWait()]
        }),
        workspace({ root_dir: WS_B, queue: [{ bead_id: 'A-1' }] })
      ],
      [state(), state({ root_dir: WS_B })]
    );

    expect(
      lanes.queue.find((item) => item.root_dir === WS_A)?.external_wait
    ).toBeDefined();
    expect(
      lanes.queue.find((item) => item.root_dir === WS_B)?.external_wait
    ).toBeUndefined();
  });
});

describe('interactive session projection', () => {
  const NO_TURN = {
    turn_state: null,
    turn_state_since: null,
    last_message: null,
    conversation: null,
    startup_wait: null
  };
  const record = {
    bead_id: 'A-1',
    kind: 'resolve',
    provider: 'claude',
    session_id: 'sid',
    mode: 'fork',
    source: 'attempt',
    fallback_reason: null,
    attempt_id: 'attempt-1',
    tmux_session: 'bdui-inquiry',
    tmux_window: 'resolve-A-1',
    state: 'live',
    settled_at: null,
    launched_at: 10,
    discord_url: 'https://discord.com/channels/1/2'
  };
  /** @type {Array<['running'|'pr_wait'|'done'|'queue', Record<string, any>]>} */
  const surfaces = [
    [
      'running',
      {
        attempts: {
          a: {
            attempt_id: 'a',
            bead_id: 'A-1',
            status: 'running',
            started_at: 1
          }
        }
      }
    ],
    ['pr_wait', { pr_wait: [{ bead_id: 'A-1', added_at: 1 }] }],
    ['done', { done: [{ bead_id: 'A-1', added_at: 1 }] }],
    ['queue', { queue: [{ bead_id: 'A-1', added_at: 1 }] }],
    [
      'running',
      { session_active: [{ bead_id: 'A-1', status: 'in_progress' }] }
    ],
    [
      'running',
      {
        attempts: {
          a: {
            attempt_id: 'a',
            bead_id: 'A-1',
            status: 'waiting',
            started_at: 1
          }
        }
      }
    ]
  ];

  test.each(surfaces)(
    'carries both live sessions onto %s (%j)',
    (lane, patch) => {
      const records = {
        'A-1:resolve': record,
        'A-1:inquiry': { ...record, kind: 'inquiry', session_id: 'inquiry-sid' }
      };

      const lanes = buildLanes(
        [workspace({ ...patch, interactive_sessions: records })],
        [state()]
      );

      expect(lanes[lane][0].interactive_sessions).toEqual([
        {
          ...record,
          bead_id: undefined,
          key: 'A-1:resolve',
          closing: false,
          discord_pending: false,
          ...NO_TURN
        },
        {
          ...record,
          bead_id: undefined,
          kind: 'inquiry',
          session_id: 'inquiry-sid',
          key: 'A-1:inquiry',
          closing: false,
          discord_pending: false,
          ...NO_TURN
        }
      ]);
    }
  );

  test('carries the server discord_pending flag (UI-vviq)', () => {
    const snapshot = workspace({
      pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
      interactive_sessions: {
        'A-1:resolve': { ...record, discord_url: null, discord_pending: true }
      }
    });

    const lanes = buildLanes([snapshot], [state()]);

    expect(lanes.pr_wait[0].interactive_sessions?.[0]?.discord_pending).toBe(
      true
    );
  });

  test('carries the turn state, its since, and the last message', () => {
    const snapshot = workspace({
      queue: [{ bead_id: 'A-1', added_at: 1 }],
      interactive_sessions: {
        'A-1:inquiry': {
          ...record,
          kind: 'inquiry',
          turn_state: 'running',
          turn_state_since: 50,
          last_message: { text: 'make test 재실행', at: 60 }
        }
      }
    });

    const lanes = buildLanes([snapshot], [state()]);

    expect(lanes.queue[0].interactive_sessions?.[0]).toMatchObject({
      turn_state: 'running',
      turn_state_since: 50,
      last_message: { text: 'make test 재실행', at: 60 }
    });
  });

  test('marks the item whose landing deploy failure the server judged', () => {
    const snapshot = workspace({
      queue: [{ bead_id: 'A-1', added_at: 1 }],
      landing_deploy_failures: { 'A-1': 'dep-1' }
    });

    const lanes = buildLanes([snapshot], [state()]);

    expect(lanes.queue[0].landing_deploy_failure).toBe(true);
  });

  test('projects an empty array when the snapshot has no sessions', () => {
    const snapshot = workspace({ queue: [{ bead_id: 'A-1', added_at: 1 }] });

    const lanes = buildLanes([snapshot], [state()]);

    expect(lanes.queue[0].interactive_sessions).toEqual([]);
  });

  test.each([
    ['exiting', null, true],
    ['live', 20, true],
    ['live', null, false]
  ])(
    'derives closing from state %s and settlement %s',
    (session_state, settled_at, closing) => {
      const snapshot = workspace({
        queue: [{ bead_id: 'A-1', added_at: 1 }],
        interactive_sessions: {
          'A-1:resolve': { ...record, state: session_state, settled_at }
        }
      });

      const lanes = buildLanes([snapshot], [state()]);

      expect(lanes.queue[0].interactive_sessions?.[0].closing).toBe(closing);
    }
  );

  test('isolates sessions by workspace even when bead ids match', () => {
    const rows = { queue: [{ bead_id: 'A-1', added_at: 1 }] };

    const lanes = buildLanes(
      [
        workspace({ ...rows, interactive_sessions: { 'A-1:resolve': record } }),
        workspace({ ...rows, root_dir: WS_B })
      ],
      [state(), state({ root_dir: WS_B })]
    );

    expect(
      lanes.queue.find((item) => item.root_dir === WS_B)?.interactive_sessions
    ).toEqual([]);
  });
});

describe('live resume window lane (UI-a119 §3.3)', () => {
  const resume_record = {
    bead_id: 'A-1',
    kind: 'external_resume',
    provider: 'claude',
    session_id: 'sid',
    mode: 'resume',
    source: 'session_ref',
    fallback_reason: null,
    attempt_id: null,
    tmux_session: 'dev',
    tmux_window: 'A-1',
    state: 'live',
    settled_at: null,
    launched_at: 1_000,
    discord_url: null
  };

  /**
   * @param {Record<string, any>} [record_patch]
   * @param {Record<string, any>} [patch]
   */
  function withResume(record_patch = {}, patch = {}) {
    return buildLanes(
      [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'consumer', status: 'open' }],
          interactive_sessions: {
            'A-1:external_resume': { ...resume_record, ...record_patch }
          },
          ...patch
        })
      ],
      [state()]
    );
  }

  test('stands a keyless open bead with a live resume window as a session tile', () => {
    const lanes = withResume();

    expect(lanes.runnable).toHaveLength(0);
    expect(lanes.running).toHaveLength(1);
    expect(lanes.running[0]).toMatchObject({
      id: 'A-1',
      title: 'consumer',
      lane: 'running',
      kind: 'session',
      status: 'open',
      started_at: 1_000
    });
  });

  test('carries the resume window onto the session tile', () => {
    const lanes = withResume();

    expect(lanes.running[0].interactive_sessions?.[0]).toMatchObject({
      kind: 'external_resume',
      tmux_session: 'dev',
      tmux_window: 'A-1'
    });
  });

  test.each([
    ['a settled record', { settled_at: 2_000 }],
    ['an exiting record', { state: 'exiting' }]
  ])('returns the bead to the candidates with %s', (_case, record_patch) => {
    const lanes = withResume(record_patch);

    expect(lanes.running).toHaveLength(0);
    expect(lanes.runnable.map((item) => item.id)).toEqual(['A-1']);
  });

  test('leaves a candidate with another kind of live session in place', () => {
    const lanes = withResume({ kind: 'resolve' });

    expect(lanes.runnable.map((item) => item.id)).toEqual(['A-1']);
  });

  test('hands a claimed bead to the in_progress session tile', () => {
    const lanes = withResume(
      {},
      {
        session_active: [
          { bead_id: 'A-1', status: 'in_progress', updated_at: 5 }
        ]
      }
    );

    expect(lanes.running).toHaveLength(1);
    expect(lanes.running[0]).toMatchObject({
      kind: 'session',
      status: 'in_progress'
    });
  });
});

describe('monitor 실행가능 repo sections (UI-eey2 §5)', () => {
  test('groups candidates per repo in workspaces_state order', () => {
    const lanes = buildLanes(
      [
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          runnable: [runnable('B-1')]
        }),
        workspace({ runnable: [runnable('A-1')] })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })]
    );

    expect(lanes.runnable_sections.map((s) => s.name)).toEqual([
      'repo-a',
      'repo-b'
    ]);
    expect(lanes.runnable_flat).toBe(false);
  });

  test('omits a repo with no candidate', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })]
    );

    expect(lanes.runnable_sections.map((s) => s.root_dir)).toEqual([WS_A]);
  });

  test('drops the repo badge from a card its section header already names', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect(lanes.runnable_sections[0].items[0].workspace_name).toBe('');
  });

  test('keeps the repo badge on a flat sort that has no section header', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()],
      { candidate_sort: 'updated_flat' }
    );

    expect(lanes.runnable_sections).toEqual([]);
    expect(lanes.runnable_flat).toBe(true);
    expect(lanes.runnable[0].workspace_name).toBe('repo-a');
  });
});

describe('monitor candidate readiness filter and sort (UI-ff10 §5·§7)', () => {
  const repo = workspace({
    runnable: [
      runnable('A-1', {
        blocked: true,
        route: 'spec_backed',
        spec_state: 'published',
        has_description: false,
        awaiting_user: false,
        worker_ineligible: false,
        spec_id: 'docs/a.md',
        published: true,
        updated_at: 30
      }),
      runnable('A-2', {
        route: 'spec_backed',
        spec_state: 'draft',
        has_description: false,
        awaiting_user: false,
        worker_ineligible: false,
        spec_id: '',
        published: false,
        updated_at: 50
      }),
      runnable('A-3', {
        route: 'spec_backed',
        spec_state: 'published',
        has_description: false,
        awaiting_user: false,
        worker_ineligible: false,
        spec_id: 'docs/c.md',
        published: true,
        updated_at: 10
      })
    ]
  });

  test('shows blocked candidates by default', () => {
    expect(CANDIDATE_FILTER_DEFAULT.show_blocked).toBe(true);

    const lanes = buildLanes([repo], [state()]);

    expect(lanes.runnable.map((r) => r.id).sort()).toEqual([
      'A-1',
      'A-2',
      'A-3'
    ]);
    expect(lanes.runnable_hidden.blocked).toBe(0);
  });

  test('hides blocked candidates and counts them when the toggle is off', () => {
    const lanes = buildLanes([repo], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, show_blocked: false }
    });

    expect(lanes.runnable.map((r) => r.id).sort()).toEqual(['A-2', 'A-3']);
    expect(lanes.runnable_hidden.blocked).toBe(1);
  });

  test('partitions all three readiness segment values', () => {
    const all = buildLanes([repo], [state()]);
    const ready = buildLanes([repo], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, readiness: 'ready' }
    });
    const not_ready = buildLanes([repo], [state()], {
      candidate_filter: {
        ...CANDIDATE_FILTER_DEFAULT,
        readiness: 'not_ready'
      }
    });

    expect(all.runnable.map((r) => r.id).sort()).toEqual(['A-1', 'A-2', 'A-3']);
    expect(ready.runnable.map((r) => r.id).sort()).toEqual(['A-1', 'A-3']);
    expect(not_ready.runnable.map((r) => r.id)).toEqual(['A-2']);
    expect(not_ready.runnable_hidden.readiness).toBe(2);
  });

  test('excludes compound-filtered rows from individual hidden counts', () => {
    const lanes = buildLanes([repo], [state()], {
      candidate_filter: {
        show_blocked: false,
        readiness: 'not_ready',
        routes: []
      }
    });

    // A-1 stays hidden when only one filter is relaxed.
    expect(lanes.runnable.map((r) => r.id)).toEqual(['A-2']);
    expect(lanes.runnable_hidden).toMatchObject({
      blocked: 0,
      readiness: 1,
      route: 0
    });
  });

  test('counts a compound-filtered row in neither control under per_control', () => {
    const lanes = buildLanes([repo], [state()], {
      candidate_filter: {
        show_blocked: false,
        readiness: 'not_ready',
        routes: []
      }
    });

    // 한쪽만 풀어도 A-1은 그대로 숨는다 — 어느 배지도 그것을 세지 않는다.
    expect(lanes.runnable.map((r) => r.id)).toEqual(['A-2']);
    expect(lanes.runnable_hidden).toMatchObject({
      blocked: 0,
      readiness: 1,
      route: 0
    });
  });

  test('counts each control alone under per_control when only one filters', () => {
    const blocked_only = buildLanes([repo], [state()], {
      candidate_filter: { show_blocked: false, readiness: 'all', routes: [] }
    });
    const readiness_only = buildLanes([repo], [state()], {
      candidate_filter: {
        show_blocked: true,
        readiness: 'not_ready',
        routes: []
      }
    });

    expect(blocked_only.runnable_hidden).toMatchObject({
      blocked: 1,
      readiness: 0,
      route: 0
    });
    expect(readiness_only.runnable_hidden).toMatchObject({
      blocked: 0,
      readiness: 2,
      route: 0
    });
  });

  test('sorts published candidates first inside their repo section', () => {
    const lanes = buildLanes([repo], [state()], {
      candidate_sort: 'repo_spec'
    });

    expect(lanes.runnable_sections[0].items.map((r) => r.id)).toEqual([
      'A-1',
      'A-3',
      'A-2'
    ]);
  });

  test('sorts ready before spec priority inside a repo', () => {
    const mixed = workspace({
      runnable: [
        runnable('A-8', {
          route: 'quick_fix',
          spec_state: 'n/a',
          has_description: true,
          awaiting_user: false,
          worker_ineligible: false,
          spec_id: 'docs/awaiting.md',
          published: false,
          updated_at: 10
        }),
        runnable('A-7', {
          route: 'spec_backed',
          spec_state: 'draft',
          has_description: false,
          awaiting_user: false,
          worker_ineligible: false,
          spec_id: 'docs/published.md',
          published: true,
          updated_at: 90
        })
      ]
    });

    const lanes = buildLanes([mixed], [state()], {
      candidate_sort: 'repo_spec'
    });

    expect(lanes.runnable_sections[0].items.map((r) => r.id)).toEqual([
      'A-8',
      'A-7'
    ]);
  });

  test('sorts by newest update inside their repo section', () => {
    const lanes = buildLanes([repo], [state()], {
      candidate_sort: 'repo_updated'
    });

    expect(lanes.runnable_sections[0].items.map((r) => r.id)).toEqual([
      'A-2',
      'A-1',
      'A-3'
    ]);
  });

  test('produces one flat newest-first list across repos', () => {
    const lanes = buildLanes(
      [
        repo,
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          runnable: [runnable('B-1', { updated_at: 40 })]
        })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })],
      { candidate_sort: 'updated_flat' }
    );

    expect(lanes.runnable.map((r) => r.id)).toEqual([
      'A-2',
      'B-1',
      'A-1',
      'A-3'
    ]);
  });
});

describe('monitor 대기 repo sections (UI-eey2 §6)', () => {
  test('keeps an empty-queue section when that repo has candidates to drag', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect(lanes.queue_groups.map((g) => g.root_dir)).toEqual([WS_A]);
    expect(lanes.queue_groups[0].sublanes.parallel).toHaveLength(0);
  });

  test('omits a repo with neither queue nor candidates', () => {
    const lanes = buildLanes([], [state()]);

    expect(lanes.queue_groups).toEqual([]);
  });

  test('carries the raw server queue length for drop-tail math', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1
            }
          }
        })
      ],
      [state()]
    );

    // DOM에는 실행중으로 빠진 A-1이 없지만 서버 배열에는 남아 있다.
    expect(lanes.queue_groups[0].sublanes.parallel).toHaveLength(1);
    expect(lanes.queue_groups[0].raw_queue_length).toBe(2);
  });

  test('reports the automation state the section header reads', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1' }] })],
      [state({ auto_advance: true })]
    );

    expect(lanes.queue_groups[0].auto_advance).toBe(true);
    expect(lanes.queue_groups[0].slots).toBeGreaterThanOrEqual(MIN_SLOTS);
  });

  test('marks a configured but empty serial lane so it can collapse to a hint', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lane_count: 2,
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial;
    expect(serial.map((lane) => lane.id)).toEqual(['s1', 's2']);
    expect(serial[0].empty).toBeUndefined();
    expect(serial[1].empty).toBe(true);
  });

  test('keeps projecting the serial lane correction count (UI-0bvr §4.3)', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
          ],
          lane_states: {
            s1: {
              occupied_by: [],
              order: ['A-1', 'A-2'],
              corrections: [{ bead_id: 'A-2', after: 'A-1' }]
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue_groups[0].sublanes.serial[0].corrections).toBe(1);
  });

  test('projects lane occupants with the running item title and state badge', () => {
    const lanes = buildLanes(
      [
        workspace({
          bead_titles: { 'A-1': '점유 중인 작업' },
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
          ],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'paused',
              started_at: 10
            }
          }
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial;
    expect(serial[0].occupants).toEqual([
      { id: 'A-1', title: '점유 중인 작업', badge: '일시정지 · 점유' }
    ]);
    expect(serial[0].items.map((item) => item.id)).toEqual(['A-2']);
  });

  test('keeps a dismissed failure as one occupant row, not a second waiting row', () => {
    const lanes = buildLanes(
      [
        workspace({
          bead_titles: { 'A-1': '점유 중인 작업' },
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
          ],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              started_at: 10,
              finished_at: 20,
              // ✕로 닫힌 실패: 실행중 레인에서는 빠지지만 레인 점유는 유지된다.
              dismissed_at: 30
            }
          }
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial;

    expect(serial[0].items.map((item) => item.id)).toEqual(['A-2']);
    expect(serial[0].occupants).toEqual([
      { id: 'A-1', title: '점유 중인 작업', badge: '실패 · 점유 유지' }
    ]);
  });

  test('keeps an occupant ghost when stale-work action_id is empty', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          admission: staleAdmission(''),
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              dismissed_at: 30
            }
          }
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial[0];
    expect([
      serial.items.map((item) => item.id),
      serial.occupants.map((item) => item.id)
    ]).toEqual([[], ['A-1']]);
  });

  test('keeps an occupant ghost when stale_work is absent', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          admission: { 'A-1': { reason: 'worktree_stale_work' } },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              dismissed_at: 30
            }
          }
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial[0];
    expect(serial.occupants.map((item) => item.id)).toEqual(['A-1']);
  });

  test('keeps an entry-less stale-work occupant as a ghost', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-2' }] }],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          admission: staleAdmission(),
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              dismissed_at: 30
            }
          }
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial[0];
    expect(serial.occupants.map((item) => item.id)).toEqual(['A-1']);
  });

  test('omits the hint entirely when the only configured serial lane is empty', () => {
    const lanes = buildLanes(
      [workspace({ serial_lane_count: 1, queue: [{ bead_id: 'A-1' }] })],
      [state()]
    );

    expect(lanes.queue_groups[0].sublanes.serial).toEqual([]);
  });

  test('keeps a non-empty single serial lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lane_count: 1,
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      [state()]
    );

    expect(lanes.queue_groups[0].sublanes.serial.map((l) => l.id)).toEqual([
      's1'
    ]);
  });
});

describe('monitor dependency chips (UI-eey2 §5.1)', () => {
  test('names only the blocker on a blocked chip', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['A-1'] },
          runnable: [runnable('A-1')]
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((r) => r.id === 'A-2');
    expect(row?.dependency_chips?.predecessors?.[0].label).toBe('⛓ A-1');
  });

  test('moves the blocker location into the chip tooltip', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['A-1'] },
          runnable: [runnable('A-1')]
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((r) => r.id === 'A-2');
    expect(row?.dependency_chips?.predecessors?.[0].title).toBe(
      '⛓ A-1 — 선행 — close될 때까지 출발하지 않는다 (실행가능)'
    );
  });

  test('marks a blocker from another repo as foreign', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['B-1'] }
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((r) => r.id === 'A-2');
    expect(row?.dependency_chips?.predecessors?.[0].foreign).toBe(true);
  });

  test('leaves a same-repo blocker chip unmarked', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['A-1'] },
          runnable: [runnable('A-1')]
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((r) => r.id === 'A-2');
    expect(row?.dependency_chips?.predecessors?.[0].foreign).toBe(undefined);
  });

  test('keeps the same blocked wording on a foreign blocker', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['B-1'] }
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((r) => r.id === 'A-2');
    expect(row?.dependency_chips?.predecessors?.[0].label).toBe('⛓ B-1');
  });

  test('draws no chip on the blocker card itself', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['A-1'] },
          runnable: [runnable('A-1')]
        })
      ],
      [state()]
    );

    const blocker = lanes.runnable.find((r) => r.id === 'A-1');
    expect(blocker?.dependency_chips).toBe(undefined);
  });

  test('draws no chip on a running tile the snapshot names no blocker for', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['A-1'] },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].dependency_chips).toBe(undefined);
  });

  test('draws a blocked chip on a running tile the snapshot names a blocker for', () => {
    const lanes = buildLanes(
      [
        workspace({
          bead_blocked_by: { 'A-1': ['A-9'] },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].dependency_chips?.predecessors?.[0].label).toBe(
      '⛓ A-9'
    );
  });

  test('draws a blocked chip on a paused running tile as well', () => {
    const lanes = buildLanes(
      [
        workspace({
          bead_blocked_by: { 'A-1': ['A-9'] },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'paused',
              started_at: 1
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].dependency_chips?.predecessors?.[0].label).toBe(
      '⛓ A-9'
    );
  });

  test('draws a blocked chip on a PR 대기 row', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['A-9'] }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].dependency_chips?.predecessors?.[0].label).toBe(
      '⛓ A-9'
    );
  });

  test('names the blocker location of a PR 대기 row in the chip tooltip', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          queue: [{ bead_id: 'A-9' }],
          bead_blocked_by: { 'A-1': ['A-9'] }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].dependency_chips?.predecessors?.[0].title).toBe(
      '⛓ A-9 — 선행 — close될 때까지 출발하지 않는다 (repo-a · 병렬 #1)'
    );
  });

  test('leaves the blocked chip clickable on the monitor', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['A-9'] }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].dependency_chips?.predecessors?.[0].openable).toBe(
      true
    );
  });

  test('draws no chip on a PR 대기 row the snapshot names no blocker for', () => {
    const lanes = buildLanes(
      [workspace({ pr_wait: [{ bead_id: 'A-1' }], bead_blocked_by: {} })],
      [state()]
    );

    expect(lanes.pr_wait[0].dependency_chips).toBe(undefined);
  });
});

describe('monitor 세션 타일 — 리뷰 세션 (UI-d7fy §5.5)', () => {
  test('draws a running head review as its own session tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 10,
              finished_at: 40
            },
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 50,
              kind: 'review_session',
              origin: 'auto',
              runner: 'codex'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running).toHaveLength(1);
    expect(lanes.running[0]).toMatchObject({
      id: 'A-1',
      attempt_id: 'r1',
      kind: 'session',
      non_occupying: true,
      can_pause: false,
      can_resume: false,
      badges: ['self 리뷰 · 자동']
    });
  });

  test('labels a clicked review session without the automatic marker', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          attempts: {
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 50,
              kind: 'review_session',
              origin: 'click'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].badges).toEqual(['리뷰']);
  });

  test('leaves the bead in PR 대기 while its review runs', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          attempts: {
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 50,
              kind: 'review_session',
              origin: 'auto'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait.map((item) => item.id)).toEqual(['A-1']);
  });

  test('never displaces the bead own running implementation tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 10
            },
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 50,
              kind: 'review_session',
              origin: 'auto'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running).toHaveLength(1);
    expect(lanes.running[0].attempt_id).toBe('t1');
  });

  test('draws no tile for a settled head review', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          attempts: {
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 50,
              finished_at: 60,
              kind: 'review_session',
              origin: 'auto'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running).toEqual([]);
  });
});

describe('monitor 완료 lane (UI-eey2 §8)', () => {
  test('asks for the three-line layout so the repo badge cannot squeeze the title', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 100 }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 10,
              finished_at: 40,
              done_kind: 'auto_merge'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].done_layout).toBe('three_line');
    expect(lanes.done[0].work_ms).toBe(30);
    expect(lanes.done[0].badges).toEqual(['자동 머지']);
    expect(lanes.done[0].workspace_name).toBe('repo-a');
  });

  test('marks an automatic head review beside the done-kind badge (UI-hk74 §7)', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 100 }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 10,
              finished_at: 40,
              done_kind: 'auto_merge'
            },
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 50,
              finished_at: 60,
              kind: 'review_session',
              origin: 'auto'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].badges).toEqual(['자동 머지', '리뷰 · 자동']);
  });

  test('keeps the done-kind badge when a later review session outlives it', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 100 }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 10,
              finished_at: 40,
              done_kind: 'auto_merge'
            },
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 50,
              finished_at: 900,
              kind: 'review_session',
              origin: 'click'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].done_kind).toBe('auto_merge');
    expect(lanes.done[0].badges).toEqual(['자동 머지', '리뷰']);
  });

  test('badges a no-delta quick_fix close as 무-delta', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 100 }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 10,
              finished_at: 40,
              done_kind: 'no_delta'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].badges).toEqual(['무-delta']);
  });

  test('badges a refuted quick_fix close as 반증', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 100 }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'done',
              started_at: 10,
              finished_at: 40,
              done_kind: 'refuted'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].badges).toEqual(['반증']);
  });

  test('drops entries older than the period bound but keeps undated ones', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [
            { bead_id: 'A-1', added_at: 10 },
            { bead_id: 'A-2', added_at: 200 },
            { bead_id: 'A-3' }
          ]
        })
      ],
      [state()],
      { done_since: 100 }
    );

    expect(lanes.done.map((r) => r.id).sort()).toEqual(['A-2', 'A-3']);
  });
});

describe('monitor exec chips (UI-eey2 §5)', () => {
  const execution_defaults = {
    supported: true,
    schema_version: 1,
    source_commit: 'abc',
    digest: 'd',
    session: { impl_runtime: 'claude' },
    orchestration: {
      runtime: 'claude',
      model: 'sonnet',
      model_id: 'claude-sonnet',
      effort: null,
      speed: null
    }
  };

  test('draws unpinned default chips for an observed empty exec_pins object', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1', { exec_pins: {} })] })],
      [
        state({
          execution_defaults: {
            ...execution_defaults,
            session: ROUTED_EXECUTION_DEFAULTS.session
          },
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.runnable[0].exec_chips?.orchestration).toMatchObject({
      pinned: false
    });
    expect(lanes.runnable[0].exec_chips?.worker).toMatchObject({
      pinned: false
    });
  });

  test('omits candidate exec chips when exec_pins is unobserved', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [
        state({
          execution_defaults: {
            ...execution_defaults,
            session: ROUTED_EXECUTION_DEFAULTS.session
          },
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.runnable[0]).not.toHaveProperty('exec_chips');
  });

  test('omits the chip row entirely when the repo defaults are unknown', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1', { exec_pins: { impl_runtime: 'codex' } })]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].exec_chips).toBeUndefined();
  });
});

describe('monitor lane fail-quiet', () => {
  test('builds empty lanes from a null payload', () => {
    const lanes = buildLanes(null, null);

    expect(lanes.runnable).toEqual([]);
    expect(lanes.queue).toEqual([]);
    expect(lanes.running).toEqual([]);
    expect(lanes.pr_wait).toEqual([]);
    expect(lanes.done).toEqual([]);
    expect(lanes.runnable_sections).toEqual([]);
  });

  test('renders a legacy runnable row that carries no workflow projection', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1', { route: 'quick_fix' })] })],
      [state()]
    );

    expect(lanes.runnable[0].workflow).toEqual({
      route: 'quick_fix',
      chips: { route: 'quick_fix' }
    });
  });

  test('uses the server workflow projection when Phase 1 supplies one', () => {
    const workflow = { route: 'full_plan', stages: { spec: { fill: 'full' } } };
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1', { workflow })] })],
      [state()]
    );

    expect(lanes.runnable[0].workflow).toBe(workflow);
  });

  // 실행중 타일에서 stepper가 빠진 뒤에도 이 투영은 실린다 (UI-yrzu §7.2):
  // 이제는 route 칩 재료다. "stepper를 그리지 않는다"는 사실은 렌더 층
  // (`running-grid.test.js`, `monitor/index.test.js`)이 고정한다.
  test('carries the bead_workflow projection onto the running tile', () => {
    const workflow = {
      route: 'spec_backed',
      stages: { spec: { fill: 'full' } }
    };
    const lanes = buildLanes(
      [
        workspace({
          bead_workflow: { 'A-1': workflow },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 5
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].workflow).toBe(workflow);
  });

  test('carries the running attempt activity and legs overlay through', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 5,
              last_activity: { at: 9, kind: 'tool', text: 'npm test' },
              legs: [{ label: '구현 unit 1 · codex', state: 'live' }]
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].last_activity?.text).toBe('npm test');
    expect(lanes.running[0].legs?.[0].state).toBe('live');
  });
});

describe('monitor attempt folding', () => {
  test('prefers the live attempt over an older paused one', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'paused',
          started_at: 10,
          session_id: 's'
        },
        t2: {
          attempt_id: 't2',
          bead_id: 'A-1',
          status: 'running',
          started_at: 5,
          session_id: 's'
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.attempt_id).toBe('t2');
  });

  test('drops the server instructions_restart verdict from the live tile', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'running',
          started_at: 5,
          session_id: 's',
          instructions_restart: { eligible: true, reason: null }
        }
      },
      new Map()
    );

    expect(map.get('A-1')).not.toHaveProperty('instructions_restart');
  });

  test('picks the newest ended attempt for the completion kind', () => {
    const attempt = latestTerminalAttempt(
      {
        t1: { attempt_id: 't1', bead_id: 'A-1', finished_at: 10 },
        t2: { attempt_id: 't2', bead_id: 'A-1', finished_at: 20 }
      },
      'A-1'
    );

    expect(attempt.attempt_id).toBe('t2');
  });

  test('projects every failed-attempt decision field', () => {
    const usage = { total_cost_usd: 1.25 };
    const cause_detail = {
      reason: 'head moved',
      command: 'git rev-parse HEAD'
    };
    const quickfix_landing = {
      cursor: 'repo_operations',
      head_sha: 'a'.repeat(40),
      reason: 'deploy_failed'
    };
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'failed',
          session_id: 'session-1',
          cause: 'quickfix_landing_failed:deploy_failed',
          cause_detail,
          finished_at: 123,
          runner: 'codex',
          model: 'sol',
          effort: 'xhigh',
          observed_effort: 'high',
          speed: 'default',
          usage,
          halted_auto_advance: true,
          quickfix_lane: true,
          quickfix_landing,
          merge_sha: 'b'.repeat(40)
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.failure).toEqual({
      cause: 'quickfix_landing_failed:deploy_failed',
      cause_detail,
      // 이 기록에는 §6 이후 필드가 없다 — 있는 척하지 않고 null로 남는다.
      summary: null,
      retry: null,
      bead_id: 'A-1',
      finished_at: 123,
      runner: 'codex',
      model: 'sol',
      effort: 'xhigh',
      observed_effort: 'high',
      speed: 'default',
      attempt_id: 't1',
      usage,
      halted_auto_advance: true,
      quickfix_lane: true,
      quickfix_landing,
      resume_eligible: true,
      resume_reason: null,
      landed: true,
      confirmation: 'merged'
    });
  });
});

describe('타임라인 투영 (record-timeline-retention §9)', () => {
  /**
   * @param {Record<string, any>} [bead_timelines]
   */
  function projectFailure(bead_timelines) {
    return activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'failed',
          cause: 'session_failed:is_error',
          cause_detail: { summary: '세션 실패' }
        }
      },
      new Map(),
      bead_timelines ? { bead_timelines } : {}
    );
  }

  test('turns the snapshot events around so the newest is first', () => {
    const map = projectFailure({
      'A-1': {
        events: [
          { event_id: 'e1', at: 1000, kind: 'dispatched', summary: '디스패치' },
          {
            event_id: 'e2',
            at: 2000,
            kind: 'attempt_failed',
            summary: '세션 실패'
          }
        ],
        log_path: '/w/log.jsonl',
        log_expired: false
      }
    });

    const failure = map.get('A-1')?.failure;

    expect(
      failure?.timeline?.map((/** @type {any} */ row) => row.event_id)
    ).toEqual(['e2', 'e1']);
    expect(failure?.log_path).toBe('/w/log.jsonl');
  });

  test('marks a log the retention policy deleted as expired', () => {
    const map = projectFailure({
      'A-1': { events: [], log_path: null, log_expired: true }
    });

    const failure = map.get('A-1')?.failure;

    expect(failure?.log_expired).toBe(true);
    expect(failure?.log_path).toBeUndefined();
  });

  test('marks a log the ladder could not read as unreadable', () => {
    const map = projectFailure({
      'A-1': {
        events: [],
        log_path: null,
        log_expired: false,
        log_unreadable: true
      }
    });

    const failure = map.get('A-1')?.failure;

    expect(failure?.log_unreadable).toBe(true);
    expect(failure?.log_expired).toBeUndefined();
  });

  test('carries the incident lines, operation facts and recovery line oldest first', () => {
    const map = projectFailure({
      'A-1': {
        events: [],
        log_path: null,
        log_expired: false,
        incidents: [
          { event_id: 'e1', at: 1000, kind: 'dispatched', summary: '디스패치' },
          {
            event_id: 'e2',
            at: 2000,
            kind: 'operation_failed',
            summary: '배포 실패 — 스크립트가 0이 아닌 코드로 끝났습니다',
            failure: true
          }
        ],
        failure_operation: {
          kind: 'deploy',
          exit_code: 1,
          summary: 'boom',
          retry_exhausted: true,
          retry_same_error: true
        },
        failure_recovery: {
          summary: '복구 분류 — 수리 대상',
          code: 'repair:repair · script_failed'
        }
      }
    });

    const failure = map.get('A-1')?.failure;

    expect(failure?.incidents).toEqual([
      { event_id: 'e1', at: 1000, kind: 'dispatched', summary: '디스패치' },
      {
        event_id: 'e2',
        at: 2000,
        kind: 'operation_failed',
        summary: '배포 실패 — 스크립트가 0이 아닌 코드로 끝났습니다',
        failure: true
      }
    ]);
    expect(failure?.operation).toEqual({
      kind: 'deploy',
      exit_code: 1,
      summary: 'boom',
      retry_exhausted: true,
      retry_same_error: true
    });
    expect(failure?.recovery_line).toEqual({
      summary: '복구 분류 — 수리 대상',
      code: 'repair:repair · script_failed'
    });
  });

  test('omits each operation fact the record does not hold', () => {
    const map = projectFailure({
      'A-1': {
        events: [],
        log_path: null,
        log_expired: false,
        failure_operation: { kind: 'verify' }
      }
    });

    const failure = map.get('A-1')?.failure;

    expect(failure?.operation).toEqual({ kind: 'verify' });
    expect('incidents' in /** @type {any} */ (failure)).toBe(false);
    expect('recovery_line' in /** @type {any} */ (failure)).toBe(false);
  });

  test('omits every history key for a bead with no snapshot entry', () => {
    const failure = projectFailure().get('A-1')?.failure;

    expect('operation' in /** @type {any} */ (failure)).toBe(false);

    expect('timeline' in /** @type {any} */ (failure)).toBe(false);
    expect('log_path' in /** @type {any} */ (failure)).toBe(false);
    expect('log_expired' in /** @type {any} */ (failure)).toBe(false);
  });

  test('drops an event that carries no summary', () => {
    const map = projectFailure({
      'A-1': {
        events: [
          { event_id: 'e1', at: 1000, kind: 'dispatched', summary: '' },
          {
            event_id: 'e2',
            at: 2000,
            kind: 'attempt_failed',
            summary: '세션 실패'
          }
        ]
      }
    });

    expect(map.get('A-1')?.failure?.timeline).toHaveLength(1);
  });
});

describe('monitor 공급자 보류 attempt 투영', () => {
  /** @returns {Record<string, any>} */
  function providerAttempt() {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        cause_detail: {
          summary: 'Claude 한도 도달',
          message: 'API Error: usage limit',
          resets_at: 2000
        },
        runner: 'claude',
        model: 'opus-4.8',
        claude_account: 'one@example.com'
      }
    };
  }

  test('classifies a provider pause as the held leaf state', () => {
    const map = activeByBead(providerAttempt(), new Map());

    expect(map.get('A-1')?.run_state).toBe('provider_hold');
  });

  test('keeps a user pause in the ordinary paused loop', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'paused',
          cause: null
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.run_state).toBe('paused');
  });

  test('projects the hold target and automatic recovery receipt', () => {
    const map = activeByBead(providerAttempt(), new Map(), {
      provider_hold: {
        claude: {
          since: 1000,
          generation: 1,
          targets: [
            {
              kind: 'usage_limit',
              model: 'opus-4.8',
              account: 'one@example.com',
              detail: 'usage_limit',
              resets_at: 2000,
              next_probe_at: 3000,
              switch_ready_at: 1500,
              switch_ready_account: 'two@example.com',
              rearm_count: 0,
              attempt_ids: ['t1'],
              auto_switch: 'none'
            }
          ]
        }
      },
      auto_resume_pending: [
        { attempt_id: 't1', generation: 1, kind: 'account_switch' }
      ],
      account_catalog: {
        claude: [
          {
            email: 'one@example.com',
            alias: '업무',
            status: 'ok',
            windows: []
          },
          { email: 'two@example.com', alias: '대안', status: 'ok', windows: [] }
        ]
      }
    });

    expect(map.get('A-1')?.hold).toMatchObject({
      kind: 'usage_limit',
      detail: 'usage_limit',
      summary: 'Claude 한도 도달',
      message: 'API Error: usage limit',
      resets_at: 2000,
      next_probe_at: 3000,
      switch_ready_at: 1500,
      switch_ready_account: 'two@example.com (대안)',
      auto_resume: 'pending',
      target: {
        model: 'opus-4.8',
        account: 'one@example.com',
        account_alias: 'one@example.com (업무)'
      }
    });
  });

  /** A claude session held on its Codex leaf's account target (UI-gggh). */
  const LEAF_HOLD = {
    codex: {
      since: 1000,
      generation: 4,
      targets: [
        {
          target_id: 'codex-target',
          kind: 'usage_limit',
          model: 'astra',
          account: 'codex-two',
          detail: 'usage_limit',
          last_error: 'codex_runner_bridge usage_limit',
          resets_at: null,
          next_probe_at: 3000,
          rearm_count: 0,
          attempt_ids: ['t1'],
          auto_switch: null
        }
      ]
    }
  };

  test('projects a claude session held on its codex leaf target', () => {
    const map = activeByBead(providerAttempt(), new Map(), {
      provider_hold: LEAF_HOLD
    });

    expect(map.get('A-1')?.hold).toMatchObject({
      kind: 'usage_limit',
      next_probe_at: 3000,
      target: { model: 'astra', account: 'codex-two' }
    });
  });

  test('draws the hold chip and codex account line on the leaf-held card', () => {
    const lanes = buildLanes(
      [workspace({ attempts: providerAttempt(), provider_hold: LEAF_HOLD })],
      [state()]
    );
    const host = document.createElement('div');

    render(runningTile(runningTileInput(lanes.running[0]), 5000), host);

    const header = host.querySelector('.rtile__hd')?.textContent || '';
    expect(header).toContain('⏳');
    expect(host.textContent).toContain('astra · codex-two');
  });

  // UI-32oq §4.3: the held account is named from the list of the runner whose
  // hold names it — a Claude session held on its Codex leaf reads the Codex
  // list, never the Claude one.
  test('names the codex leaf account by its email on the leaf-held card', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: providerAttempt(),
          provider_hold: LEAF_HOLD,
          account_catalog: {
            claude: [{ email: 'one@example.com', alias: '업무' }],
            codex: [
              {
                key: 'codex-two',
                email: 'two@example.com',
                alias: null,
                plan: 'plus',
                number: 2
              }
            ]
          }
        })
      ],
      [state()]
    );
    const host = document.createElement('div');

    render(runningTile(runningTileInput(lanes.running[0]), 5000), host);

    expect(host.textContent).toContain('astra · two@example.com');
  });

  test('names the codex switch-ready account of a leaf hold by its email', () => {
    const leaf = LEAF_HOLD.codex.targets[0];
    const map = activeByBead(providerAttempt(), new Map(), {
      provider_hold: {
        codex: {
          ...LEAF_HOLD.codex,
          targets: [
            {
              ...leaf,
              auto_switch: 'none',
              switch_ready_account: 'codex-three'
            }
          ]
        }
      },
      account_catalog: {
        claude: [{ email: 'one@example.com', alias: '업무' }],
        codex: [{ key: 'codex-three', email: 'three@example.com' }]
      }
    });

    expect(map.get('A-1')?.hold?.switch_ready_account).toBe(
      'three@example.com'
    );
  });

  test('carries the account-switch refusal reason to the tile', () => {
    const map = activeByBead(providerAttempt(), new Map(), {
      provider_hold: {
        claude: {
          since: 1000,
          generation: 1,
          targets: [
            {
              kind: 'usage_limit',
              model: 'opus-4.8',
              account: 'one@example.com',
              detail: 'usage_limit',
              resets_at: null,
              rearm_count: 0,
              attempt_ids: ['t1'],
              auto_switch: 'disabled'
            }
          ]
        }
      }
    });

    expect(map.get('A-1')?.hold?.auto_switch).toBe('disabled');
  });

  test('omits the cap reason the auto-resume verdict already reports', () => {
    const map = activeByBead(providerAttempt(), new Map(), {
      provider_hold: {
        claude: {
          since: 1000,
          generation: 1,
          targets: [
            {
              kind: 'usage_limit',
              model: 'opus-4.8',
              account: 'one@example.com',
              detail: 'usage_limit',
              resets_at: null,
              rearm_count: 0,
              attempt_ids: ['t1'],
              auto_switch: 'cap'
            }
          ]
        }
      }
    });

    expect(map.get('A-1')?.hold?.auto_switch).toBe(undefined);
    expect(map.get('A-1')?.hold?.auto_resume).toBe('disarmed');
  });

  test('carries the last live preempt skip into the hold tile', () => {
    const attempts = providerAttempt();
    attempts.t1.live_preempt_last_skip = { at: 4000, reason: 'no_candidate' };

    const map = activeByBead(attempts, new Map());

    expect(map.get('A-1')?.hold?.live_preempt_skipped_at).toBe(4000);
  });

  // UI-87gn §3.5: 렌더러는 계보로 상한을 다시 판정하지 않는다.
  test('derives no disarmed verdict from the resume lineage alone', () => {
    const attempts = providerAttempt();
    attempts.t0 = {
      attempt_id: 't0',
      bead_id: 'A-0',
      status: 'superseded',
      auto_resume_kind: 'provider_outage'
    };
    attempts.t1.auto_resume_kind = 'provider_outage';
    attempts.t1.resumed_from = 't0';

    const map = activeByBead(attempts, new Map());

    expect(map.get('A-1')?.hold?.auto_resume).toBe(undefined);
  });

  test('carries workspace hold material into the running lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: providerAttempt(),
          provider_hold: {
            claude: {
              since: 1000,
              generation: 1,
              targets: [
                {
                  kind: 'usage_limit',
                  model: 'opus-4.8',
                  account: 'one@example.com',
                  detail: 'usage_limit',
                  resets_at: 2000,
                  next_probe_at: 3000,
                  rearm_count: 0,
                  attempt_ids: ['t1'],
                  auto_switch: 'cap'
                }
              ]
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0]).toMatchObject({
      run_state: 'provider_hold',
      hold: { auto_resume: 'disarmed' }
    });
  });
});

// 보류 기록이 없는 공급자 보류 타일의 거절 재료 (2026-10-01 stall-reconcile D5).
// 활성 보류가 있으면 프로브가 판정하므로 지금 표시 그대로다.
describe('공급자 보류 타일의 자동 재개 거절 재료 (stall-reconcile D5)', () => {
  /** @returns {Record<string, any>} */
  function refusedAttempt() {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        runner: 'claude',
        auto_resume_refused: 'bd_snapshot_failed',
        auto_resume_refusal: {
          at: 1000,
          count: 1,
          kind: 'transient',
          next_at: 301000
        }
      }
    };
  }

  test('keeps an early wait in the usage-limit lane after its hold is released', () => {
    const attempts = refusedAttempt();
    attempts.t1.cause = 'provider_outage:early_provider_wait';
    attempts.t1.auto_resume_refused = 'no_progress';

    const map = activeByBead(attempts, new Map());

    const hold = map.get('A-1')?.hold;
    expect(hold).toMatchObject({
      kind: 'usage_limit',
      detail: 'early_provider_wait'
    });
    expect(hold?.resets_at).toBeUndefined();
  });

  test('carries the refusal kind, next time and reason without an active hold', () => {
    const map = activeByBead(refusedAttempt(), new Map());

    expect(map.get('A-1')?.hold?.auto_resume_refusal).toEqual({
      kind: 'transient',
      next_at: 301000,
      reason: 'bd_snapshot_failed'
    });
  });

  test('leaves the refusal out while the runner has an active hold', () => {
    const map = activeByBead(refusedAttempt(), new Map(), {
      provider_hold: {
        claude: {
          since: 1000,
          generation: 1,
          targets: [
            {
              kind: 'usage_limit',
              detail: 'usage_limit',
              attempt_ids: ['t1'],
              rearm_count: 0
            }
          ]
        }
      }
    });

    expect(map.get('A-1')?.hold?.auto_resume_refusal).toBe(undefined);
  });

  test('leaves the refusal out of a record written before it existed', () => {
    const attempts = refusedAttempt();
    delete attempts.t1.auto_resume_refusal;

    const map = activeByBead(attempts, new Map());

    expect(map.get('A-1')?.hold?.auto_resume_refusal).toBe(undefined);
  });
});

// 진척 없는 반복으로 멈춘 attempt (UI-87gn §3.5): 같은 러너에 다른 러너 전체
// 보류가 남아 있어도 이 attempt는 자동으로 재개되지 않으므로 조치 필요다.
describe('no-progress cap refusal under another runner-wide hold (UI-87gn)', () => {
  /** @returns {Record<string, any>} */
  function cappedAttempts() {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        cause_detail: { resets_at: new Date(2026, 9, 14, 0, 30).getTime() },
        runner: 'claude',
        auto_resume_kind: 'provider_outage',
        auto_resume_refused: 'no_progress',
        auto_resume_refusal: {
          at: 1000,
          count: 1,
          kind: 'permanent',
          next_at: null
        }
      }
    };
  }

  const OTHER_RUNNER_HOLD = {
    claude: {
      since: 1000,
      generation: 2,
      targets: [
        {
          kind: 'outage',
          model: 'opus',
          account: null,
          detail: 'overloaded_529',
          attempt_ids: ['other'],
          rearm_count: 0
        }
      ]
    }
  };

  /**
   * @returns {HTMLElement}
   */
  function renderCappedTile() {
    const lanes = buildLanes(
      [
        workspace({
          attempts: cappedAttempts(),
          provider_hold: OTHER_RUNNER_HOLD
        })
      ],
      [state()]
    );
    const host = document.createElement('div');
    render(runningTile(runningTileInput(lanes.running[0]), 5000), host);
    return host;
  }

  test('keeps the no-progress refusal through another runner-wide hold', () => {
    const map = activeByBead(cappedAttempts(), new Map(), {
      provider_hold: OTHER_RUNNER_HOLD
    });

    expect(map.get('A-1')?.hold?.auto_resume_refusal).toEqual({
      kind: 'permanent',
      next_at: null,
      reason: 'no_progress'
    });
  });

  test('draws the action-required badge on the card', () => {
    const host = renderCappedTile();

    const summary = /** @type {HTMLElement} */ (
      host.querySelector('.rtile__hd .wait-verdict summary')
    );
    expect([
      summary.textContent?.trim(),
      summary.getAttribute('data-verdict')
    ]).toEqual([
      '⛔ 조치 필요 · 자동 재개 안 함 · 진척 없는 반복',
      'action_required'
    ]);
  });

  test('draws no past reset-time hold chip on the card', () => {
    const host = renderCappedTile();

    const header = host.querySelector('.rtile__hd')?.textContent || '';
    expect(header).not.toContain('⏳ 공급자 보류');
  });
});

// 일시 admission 배지의 기록 시각 꼬리 (2026-10-01 stall-reconcile D4).
describe('일시 admission 배지 시각 (stall-reconcile D4)', () => {
  test.each(['bd_snapshot_failed', 'gh_unavailable', 'git_error'])(
    'appends the record clock to the %s badge',
    (reason) => {
      const at = new Date(2026, 9, 1, 9, 1).getTime();
      const lanes = buildLanes(
        [
          workspace({
            runnable: [runnable('A-1')],
            admission: { 'A-1': { reason, at } }
          })
        ],
        [state()]
      );

      expect(lanes.runnable[0].reason).toBe(
        `⛔ ${reason} · ${formatClockLocal(at)}`
      );
    }
  );

  test('keeps a non-transient badge without the clock', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1')],
          admission: {
            'A-1': { reason: 'worktree_stale_work', at: Date.now() }
          }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].reason).toBe('⛔ worktree_stale_work');
  });

  test('appends the clock to a waiting row badge too', () => {
    const at = new Date(2026, 9, 1, 9, 1).getTime();
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1', added_at: 1 }],
          admission: { 'A-1': { reason: 'bd_snapshot_failed', at } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe(
      `⛔ bd_snapshot_failed · ${formatClockLocal(at)}`
    );
  });
});

// `⏏ 내려옴` 칩 재료 (2026-10-01 stall-reconcile D8): 후보 카드와 출발 전 대기
// 행에만 싣는다 — 닫힌 이슈는 그 자리에 서지 않는다.
describe('내려옴 칩 재료 (stall-reconcile D8)', () => {
  const WITHDRAWN = {
    attempt_id: 'w1',
    at: 5000,
    from_status: 'running',
    from_cause: null,
    worktree_path: '/repo/.worktrees/A-1',
    worktree_present: true,
    branch: 'A-1',
    has_session: true
  };

  test('carries the withdrawn material to the candidate card', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1')],
          withdrawn_beads: { 'A-1': WITHDRAWN }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].withdrawn).toEqual({
      at: 5000,
      from_status: 'running',
      from_cause: null,
      worktree_path: '/repo/.worktrees/A-1',
      branch: 'A-1',
      has_session: true
    });
  });

  test('carries the withdrawn material to a waiting row', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1', added_at: 1 }],
          withdrawn_beads: { 'A-1': WITHDRAWN }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].withdrawn?.from_status).toBe('running');
  });

  test('drops the worktree path the server no longer finds', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1')],
          withdrawn_beads: {
            'A-1': { ...WITHDRAWN, worktree_present: false }
          }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].withdrawn?.worktree_path).toBe(null);
  });

  test('keeps the chip material when the entry lacks its facts', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1')],
          withdrawn_beads: { 'A-1': { attempt_id: 'w1' } }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].withdrawn).toEqual({
      at: null,
      from_status: null,
      from_cause: null,
      worktree_path: null,
      branch: null,
      has_session: false
    });
  });

  test('carries nothing for a bead outside the projection', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect(Object.hasOwn(lanes.runnable[0], 'withdrawn')).toBe(false);
  });
});

describe('monitor 대기 attempt 투영 (UI-5ym8 §3.1·§3.3·§6)', () => {
  test('projects a parked attempt as its own run state', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'parked',
          started_at: 10,
          finished_at: 20,
          cause: 'session_parked',
          cause_detail: {
            summary: '사용자 결정 대기',
            awaiting_user: 'spec_review',
            bead_status: 'in_progress'
          }
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.run_state).toBe('parked');
  });

  test('carries the parked session summary onto the tile projection', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'parked',
          cause: 'session_parked',
          cause_detail: { summary: '사용자 결정 대기' }
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.failure?.summary).toBe('사용자 결정 대기');
    expect(map.get('A-1')?.failure?.bead_id).toBe('A-1');
  });

  test('refuses to resume a parked attempt', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'parked',
          session_id: 'sid',
          cause: 'session_parked'
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.can_resume).toBe(false);
    expect(map.get('A-1')?.failure?.resume_eligible).toBe(false);
  });

  test('points a parked attempt at its inquiry session exit', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'parked',
          cause: 'session_parked'
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.failure?.resume_reason).toBe(
      '확인 필요 — [이어하기]로 같은 세션과 대화합니다'
    );
  });

  test('late delivery carries the latest deferral into the shared card', () => {
    const retry = {
      cause: 'network',
      attempts: 1,
      max: 3,
      next_at: 3000,
      deferred_reason: 'provider_gate'
    };

    const map = activeByBead(
      { a: { attempt_id: 'a', bead_id: 'B', status: 'retry_wait', retry } },
      new Map()
    );

    expect(map.get('B')?.retry).toEqual(retry);
  });

  test('projects a retry_wait attempt with its backoff facts', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'retry_wait',
          retry: {
            cause: 'session_failed:is_error',
            attempts: 1,
            max: 3,
            next_at: 5000,
            origin_attempt_id: 't1'
          }
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.run_state).toBe('retry_wait');
    expect(map.get('A-1')?.retry).toEqual({
      cause: 'session_failed:is_error',
      attempts: 1,
      max: 3,
      next_at: 5000
    });
  });

  test('hides a superseded attempt', () => {
    const map = activeByBead(
      {
        t1: { attempt_id: 't1', bead_id: 'A-1', status: 'superseded' }
      },
      new Map()
    );

    expect(map.has('A-1')).toBe(false);
  });

  test('lets a newer running attempt win over an earlier park', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'parked',
          started_at: 10
        },
        t2: {
          attempt_id: 't2',
          bead_id: 'A-1',
          status: 'running',
          started_at: 20
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.run_state).toBe('running');
  });

  test('hides a dismissed park', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'parked',
          dismissed_at: 99
        }
      },
      new Map()
    );

    expect(map.has('A-1')).toBe(false);
  });

  test('leaves a parked bead out of the failed lane state', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'parked',
              started_at: 5,
              cause: 'session_parked',
              cause_detail: { summary: '사용자 결정 대기' }
            }
          }
        })
      ],
      [state()]
    );

    const row = lanes.running.find((item) => item.id === 'A-1');
    expect(row?.run_state).toBe('parked');
    expect(row?.alert).toBe(false);
    expect(row?.badges).toEqual(['⏸ 확인 필요']);
  });
});

describe('recovery wait projection', () => {
  /** @param {Record<string, any>} [patch] */
  function recoveryAttempt(patch = {}) {
    return {
      attempt_id: 'recovery',
      bead_id: 'A-1',
      status: 'waiting',
      started_at: 20,
      finished_at: 30,
      session_id: 'saved-session',
      cause: 'session_ended_unresolved',
      cause_detail: {
        recovery: {
          classification: 'unknown',
          disposition: 'wait',
          reason: 'unclassified',
          policy_schema: 1,
          no_progress: { count: 1, key: 'same-error' }
        }
      },
      ...patch
    };
  }

  test('preserves recovery facts separately from failure facts', () => {
    const projected = activeByBead(
      { recovery: recoveryAttempt() },
      new Map()
    ).get('A-1');

    expect(projected).toMatchObject({
      run_state: 'waiting',
      can_resume: false,
      wait: {
        cause: 'session_ended_unresolved',
        since: 30,
        blockers: [],
        recovery: {
          classification: 'unknown',
          disposition: 'wait',
          reason: 'unclassified',
          label: '확인 필요',
          no_progress: { count: 1, key: 'same-error' }
        }
      }
    });
    expect(projected.wait.recovery.sentence).toContain(
      '세션에서 원인과 결과를 확인'
    );
    expect(projected.failure).toBeUndefined();
  });

  test.each(['', null, undefined])(
    'withholds resume without a saved session (%s)',
    (session_id) => {
      const projected = activeByBead(
        { recovery: recoveryAttempt({ session_id }) },
        new Map()
      ).get('A-1');

      expect(projected.can_resume).toBe(false);
    }
  );

  test('withholds resume after a child has already inherited the session', () => {
    const projected = activeByBead(
      {
        recovery: recoveryAttempt(),
        child: {
          attempt_id: 'child',
          bead_id: 'A-1',
          kind: 'review_session',
          status: 'done',
          resumed_from: 'recovery'
        }
      },
      new Map()
    ).get('A-1');

    expect(projected.can_resume).toBe(false);
  });

  test.each([false, true])(
    'keeps recovery ahead of historical failure regardless of snapshot order (%s)',
    (reverse) => {
      const entries = [
        [
          'old',
          {
            attempt_id: 'old',
            bead_id: 'A-1',
            status: 'failed',
            started_at: 10,
            finished_at: 15
          }
        ],
        ['recovery', recoveryAttempt()]
      ];
      const attempts = Object.fromEntries(
        reverse ? entries.reverse() : entries
      );

      const lanes = buildLanes(
        [workspace({ attempts, bead_blocked_by: { 'A-1': [] } })],
        [state()]
      );

      expect(lanes.running).toHaveLength(1);
      expect(lanes.running[0]).toMatchObject({
        run_state: 'waiting',
        badges: ['⏸ 확인 필요'],
        alert: false,
        failure: null
      });
      expect(
        lanes.running.filter((item) => item.run_state === 'failed')
      ).toEqual([]);
      expect(attempts.old.status).toBe('failed');
    }
  );

  test('labels the live recovery child with its current work', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            recovery: recoveryAttempt(),
            child: {
              attempt_id: 'child',
              bead_id: 'A-1',
              status: 'running',
              started_at: 40,
              resumed_from: 'recovery'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running).toHaveLength(1);
    expect(lanes.running[0]).toMatchObject({
      run_state: 'running',
      status_label: '복구 중',
      alert: false
    });
  });
});

describe('선행 대기 attempt 투영 (선행 대기 계층 §5.1)', () => {
  /**
   * @param {Partial<Record<string, any>>} [patch]
   * @returns {Record<string, any>}
   */
  function waitingAttempt(patch = {}) {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'waiting',
        started_at: 10,
        finished_at: 20,
        cause: 'prerequisite_unmet',
        cause_detail: {
          summary: '선행 Analysis-2zly 미충족으로 착수하지 않았습니다',
          blockers: [{ id: 'Analysis-2zly', rig: 'Analysis', status: 'open' }],
          bead_status: 'open'
        },
        ...patch
      }
    };
  }

  /**
   * Cause를 알 수 없는 `waiting` attempt — 강등 판정이 fail-closed로
   * 타일을 유지하는 갈래다 (false).
   *
   * @param {Partial<Record<string, any>>} [patch]
   * @returns {Record<string, any>}
   */
  function unknownWaitingAttempt(patch = {}) {
    const attempts = waitingAttempt(patch);
    delete attempts.t1.cause;
    return attempts;
  }

  /**
   * Queue lane 하나를 가진 워크스페이스이다. 강등된 bead는 실행 중 타일이
   * 아니라 이 병렬 큐 행이 대표한다.
   *
   * @param {Partial<Record<string, any>>} [patch]
   * @returns {Record<string, any>}
   */
  function queuedWorkspace(patch = {}) {
    return workspace({ queue: [{ bead_id: 'A-1' }], ...patch });
  }

  /**
   * @param {string[]} blocker_ids
   * @returns {Record<string, any>}
   */
  function waitingOn(blocker_ids) {
    const attempts = waitingAttempt();
    attempts.t1.cause_detail.blockers = blocker_ids.map((id) => ({
      id,
      rig: null,
      status: 'open'
    }));
    return attempts;
  }

  test('keeps a prerequisite wait out of the running projection', () => {
    const map = activeByBead(waitingAttempt(), new Map());

    expect(map.has('A-1')).toBe(false);
  });

  test('projects a waiting attempt of unknown cause as its own run state', () => {
    const map = activeByBead(unknownWaitingAttempt(), new Map());

    expect(map.get('A-1')?.run_state).toBe('waiting');
  });

  test('keeps a waiting tile when stale_work is absent', () => {
    const map = activeByBead(unknownWaitingAttempt(), new Map(), {
      admission: { 'A-1': { reason: 'worktree_stale_work' } }
    });

    expect(map.get('A-1')?.run_state).toBe('waiting');
  });

  test('keeps a waiting tile when stale-work action_id is empty', () => {
    const map = activeByBead(unknownWaitingAttempt(), new Map(), {
      admission: staleAdmission('')
    });

    expect(map.get('A-1')?.run_state).toBe('waiting');
  });

  test('carries the proven blockers onto the wait projection', () => {
    const map = activeByBead(unknownWaitingAttempt(), new Map());

    expect(map.get('A-1')?.wait).toEqual({
      summary: '선행 Analysis-2zly 미충족으로 착수하지 않았습니다',
      blockers: [{ id: 'Analysis-2zly', rig: 'Analysis', status: 'open' }],
      since: 20
    });
  });

  test('projects no failure material for a waiting attempt', () => {
    const map = activeByBead(unknownWaitingAttempt(), new Map());

    expect(map.get('A-1')?.failure).toBeUndefined();
  });

  test('refuses to resume a waiting attempt', () => {
    const map = activeByBead(
      unknownWaitingAttempt({ session_id: 'sid' }),
      new Map()
    );

    expect(map.get('A-1')?.can_resume).toBe(false);
  });

  test('withholds manual resume for a historic base movement wait', () => {
    const map = activeByBead(
      waitingAttempt({
        cause: 'base_moved',
        session_id: 'sid-base-moved',
        cause_detail: {
          candidate_sha: 'd'.repeat(40),
          base_sha: 'a'.repeat(40)
        }
      }),
      new Map()
    );

    expect(map.get('A-1')).toMatchObject({
      run_state: 'waiting',
      can_resume: false,
      wait: { blockers: [] }
    });
  });

  test('demotes a prerequisite wait to its parallel queue row', () => {
    const lanes = buildLanes(
      [queuedWorkspace({ attempts: waitingAttempt() })],
      [state()]
    );

    expect({
      running: lanes.running.map((item) => item.id),
      queue: lanes.queue.map((item) => item.id)
    }).toEqual({ running: [], queue: ['A-1'] });
  });

  test('demotes a prerequisite wait to its serial lane entry', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          attempts: waitingAttempt()
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial[0];
    expect({
      running: lanes.running.map((item) => item.id),
      items: serial.items.map((item) => item.id),
      seq: serial.items[0]?.seq
    }).toEqual({ running: [], items: ['A-1'], seq: 1 });
  });

  test('keeps a base-moved wait on its running tile', () => {
    const lanes = buildLanes(
      [queuedWorkspace({ attempts: waitingAttempt({ cause: 'base_moved' }) })],
      [state()]
    );

    expect(lanes.running.map((item) => item.id)).toEqual(['A-1']);
  });

  test('projects scheduled base movement as a retry tile without a prerequisite badge', () => {
    const attempts = waitingAttempt({
      cause: 'base_moved',
      cause_detail: { blockers: [] },
      retry: { cause: 'base_moved', attempts: 1, max: 3, next_at: 120_020 },
      quickfix_landing: { reason: 'base_moved', head_sha: 'd'.repeat(40) }
    });

    const lanes = buildLanes([queuedWorkspace({ attempts })], [state()]);

    expect(lanes.running).toMatchObject([
      {
        id: 'A-1',
        run_state: 'retry_wait',
        badges: ['↻ 재시도 대기'],
        retry: { next_at: 120_020 }
      }
    ]);
    expect(lanes.running[0].wait).toBeNull();
  });

  test('keeps a recovery wait on its running tile', () => {
    const attempts = waitingAttempt({ cause: 'session_ended_unresolved' });
    attempts.t1.cause_detail.recovery = {
      classification: 'no_progress',
      disposition: 'hold',
      reason: '진행 없음',
      no_progress: null,
      label: null,
      sentence: null
    };

    const lanes = buildLanes([queuedWorkspace({ attempts })], [state()]);

    expect(lanes.running.map((item) => item.id)).toEqual(['A-1']);
  });

  test('keeps a waiting attempt of unknown cause on its running tile', () => {
    const lanes = buildLanes(
      [queuedWorkspace({ attempts: unknownWaitingAttempt() })],
      [state()]
    );

    const row = lanes.running.find((item) => item.id === 'A-1');
    expect(row?.badges).toEqual(['⛓ 선행 대기']);
    expect(row?.alert).toBe(false);
  });

  test('moves a frozen blocker missing from the open set to released', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['A-X', 'A-Y']),
          bead_blocked_by: { 'A-1': ['A-Y'] }
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((item) => item.id === 'A-1');
    expect({
      open: row?.blocked_by,
      released: row?.dependency_chips?.released?.map((chip) => chip.id)
    }).toEqual({
      open: ['A-Y'],
      released: ['A-X']
    });
  });

  test('lists a proven blocker once when the decoration already carries it', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingAttempt(),
          bead_blocked_by: { 'A-1': ['Analysis-2zly'] }
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((item) => item.id === 'A-1');
    expect(row?.blocked_by).toEqual(['Analysis-2zly']);
  });

  test('marks all frozen blockers released after their edges disappear', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['A-X', 'A-Y']),
          bead_blocked_by: { 'A-1': [] }
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((item) => item.id === 'A-1');
    expect({
      open: row?.blocked_by,
      released: row?.dependency_chips?.released?.map((chip) => chip.id)
    }).toEqual({ open: [], released: ['A-X', 'A-Y'] });
  });

  test('keeps every frozen blocker open when the current key is absent', () => {
    const lanes = buildLanes(
      [queuedWorkspace({ attempts: waitingOn(['A-X', 'A-Y']) })],
      [state()]
    );

    const row = lanes.queue.find((item) => item.id === 'A-1');
    expect({
      open: row?.blocked_by,
      released: row?.dependency_chips?.released
    }).toEqual({ open: ['A-X', 'A-Y'], released: undefined });
  });

  test('shows a newly added blocker beside the released frozen one', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['A-X']),
          bead_blocked_by: { 'A-1': ['A-Z'] }
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((item) => item.id === 'A-1');
    expect({
      open: row?.blocked_by,
      released: row?.dependency_chips?.released?.map((chip) => chip.id)
    }).toEqual({ open: ['A-Z'], released: ['A-X'] });
  });

  test('uses a visible blocker workspace name before its root basename', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['B-1']),
          bead_blocked_by: { 'A-1': ['B-1'] },
          blocker_workspaces: { 'B-1': WS_B }
        }),
        workspace({
          root_dir: WS_B,
          name: '표시-repo-b',
          queue: [{ bead_id: 'B-1' }]
        })
      ],
      [
        state(),
        state({ root_dir: WS_B, name: '표시-repo-b', issue_prefix: 'B' })
      ]
    );

    const chip = lanes.queue.find((item) => item.id === 'A-1')?.dependency_chips
      ?.predecessors?.[0];
    expect([chip?.label, chip?.title]).toEqual([
      '⛓ B-1',
      expect.stringContaining('다른 저장소(표시-repo-b)의 이슈')
    ]);
  });

  test('falls back to a blocker owner root basename', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['B-1']),
          bead_blocked_by: { 'A-1': ['B-1'] },
          blocker_workspaces: { 'B-1': WS_B }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.predecessors?.[0];
    expect([chip?.label, chip?.title]).toEqual([
      '⛓ B-1',
      expect.stringContaining('다른 저장소(repo-b)의 이슈')
    ]);
  });

  test('carries a foreign owner onto a resolved blocker chip', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['B-1']),
          bead_blocked_by: { 'A-1': [] },
          blocker_workspaces: { 'B-1': WS_B }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.released?.[0];
    expect([chip?.label, chip?.title, chip?.openable, chip?.root_dir]).toEqual([
      '🔓 B-1',
      expect.stringContaining('다른 저장소(repo-b)의 이슈'),
      true,
      WS_B
    ]);
  });

  test('opens a foreign predecessor known only by the owner map', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['B-1']),
          bead_blocked_by: { 'A-1': ['B-1'] },
          blocker_workspaces: { 'B-1': WS_B }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.predecessors?.[0];
    expect([chip?.openable, chip?.root_dir]).toEqual([true, WS_B]);
  });

  test('carries the card repo onto an unplaced same-repo resolved chip', () => {
    const lanes = buildLanes(
      [
        queuedWorkspace({
          attempts: waitingOn(['A-X']),
          bead_blocked_by: { 'A-1': [] }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.released?.[0];
    expect([chip?.openable, chip?.root_dir]).toEqual([true, WS_A]);
  });

  test('keeps other held states despite a stale-work admission', () => {
    const attempts = {
      parked: {
        attempt_id: 'parked',
        bead_id: 'A-1',
        status: 'parked',
        cause: 'session_parked'
      },
      retry: {
        attempt_id: 'retry',
        bead_id: 'A-2',
        status: 'retry_wait'
      },
      provider: {
        attempt_id: 'provider',
        bead_id: 'A-3',
        status: 'paused',
        cause: 'provider_outage:usage_limit'
      }
    };
    const admission = Object.fromEntries(
      ['A-1', 'A-2', 'A-3'].map((id) => [
        id,
        { reason: 'worktree_stale_work', stale_work: { action_id: id } }
      ])
    );

    const map = activeByBead(attempts, new Map(), { admission });

    expect(['A-1', 'A-2', 'A-3'].map((id) => map.get(id)?.run_state)).toEqual([
      'parked',
      'retry_wait',
      'provider_hold'
    ]);
  });
});

describe('configured serial lanes of a repo group (UI-5cmo §3.1)', () => {
  test('keeps the one empty configured serial lane the Worker tab hides', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lane_count: 1,
          serial_lanes: [{ id: 's1', entries: [] }],
          runnable: [runnable('A-1')]
        })
      ],
      [state()]
    );

    const group = lanes.queue_groups[0];
    expect(group.sublanes.serial).toEqual([]);
    expect(
      (group.configured_serial || []).map((lane) => [lane.id, lane.empty])
    ).toEqual([['s1', true]]);
  });

  test('counts as many configured lanes as the snapshot serial_lane_count', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lane_count: 3,
          serial_lanes: [
            { id: 's1', entries: [] },
            { id: 's2', entries: [{ bead_id: 'A-2' }] },
            { id: 's3', entries: [] }
          ],
          runnable: [runnable('A-1')]
        })
      ],
      [state()]
    );

    const group = lanes.queue_groups[0];
    expect((group.configured_serial || []).map((lane) => lane.id)).toEqual([
      's1',
      's2',
      's3'
    ]);
    expect(group.serial_lane_count).toBe(3);
  });

  test('leaves an empty lane past the configured count out', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lane_count: 1,
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-2' }] },
            { id: 's2', entries: [] }
          ]
        })
      ],
      [state()]
    );

    expect(
      (lanes.queue_groups[0].configured_serial || []).map((lane) => lane.id)
    ).toEqual(['s1']);
  });
});

describe('monitor 병렬 통합 큐 (UI-e6hw §4.1)', () => {
  test('flattens every visible repo queue into one list ordered by repo name', () => {
    const lanes = buildLanes(
      [
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-1' }]
        }),
        workspace({ queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] })
      ],
      [state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' }), state()]
    );

    expect(lanes.parallel_rows.map((row) => row.id)).toEqual([
      'A-1',
      'A-2',
      'B-1'
    ]);
  });

  test('keeps each row numbered inside its own repo queue', () => {
    const lanes = buildLanes(
      [
        workspace({ queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-1' }]
        })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })]
    );

    expect(
      lanes.parallel_rows.map((row) => [row.id, row.queue_position])
    ).toEqual([
      ['A-1', 1],
      ['A-2', 2],
      ['B-1', 1]
    ]);
  });

  test('carries the repo badge on every parallel row', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1' }] })],
      [state()]
    );

    expect(lanes.parallel_rows[0].workspace_name).toBe('repo-a');
  });

  test('exposes the raw server queue length per repo', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 10
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.parallel_raw_length).toEqual({ [WS_A]: 2 });
    expect(lanes.parallel_rows.map((row) => row.id)).toEqual(['A-2']);
  });

  test('maps every placed bead to the repo that owns it', () => {
    const lanes = buildLanes(
      [
        workspace({ queue: [{ bead_id: 'A-1' }] }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          runnable: [runnable('B-1')]
        })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })]
    );

    expect(lanes.owner_of).toEqual({ 'A-1': WS_A, 'B-1': WS_B });
  });
});

describe('monitor 세션 진행 이슈 (UI-yrzu §5)', () => {
  /**
   * @param {string} id
   * @param {Partial<Record<string, any>>} [patch]
   */
  function sessionActive(id, patch = {}) {
    return {
      bead_id: id,
      title: `title ${id}`,
      status: 'in_progress',
      route: 'spec_backed',
      spec_id: '',
      labels: [],
      created_at: null,
      updated_at: 2000,
      started_at: 1000,
      workflow: null,
      blocked: false,
      blocked_by: [],
      ...patch
    };
  }

  test('projects a session row into the running lane as a session tile', () => {
    const lanes = buildLanes(
      [workspace({ session_active: [sessionActive('A-1')] })],
      [state()]
    );

    const tile = lanes.running[0];
    expect(tile.kind).toBe('session');
    expect(Object.hasOwn(tile, 'lane_origin')).toBe(false);
    expect(tile.lane).toBe('running');
    expect(tile.status).toBe('in_progress');
    expect(tile.draggable).toBe(false);
    expect(tile.can_pause).toBe(false);
    expect(tile.can_resume).toBe(false);
    expect(tile.exec_chips).toBe(null);
    expect(tile.usage).toBe(null);
    expect(tile.legs).toEqual([]);
    expect(tile.last_activity).toBe(null);
    expect(tile.badges).toEqual([]);
    expect(tile.alert).toBe(false);
  });

  test.each([
    [undefined, ''],
    ['high', ' · high']
  ])(
    'projects current conversation delegation with effort %s',
    (effort, suffix) => {
      const lanes = buildLanes(
        [
          workspace({
            session_active: [
              sessionActive('A-1', {
                session_observation: {
                  provider: 'codex',
                  session_id: 'root',
                  model: 'gpt-5.6-sol',
                  usage: { input_tokens: 100, output_tokens: 10 },
                  usage_legs: [],
                  delegations: [
                    {
                      agent_path: '/root/implementation',
                      effort,
                      model: 'gpt-5.6-terra',
                      status: 'failed',
                      usage: { input_tokens: 20, output_tokens: 2 }
                    }
                  ]
                }
              })
            ]
          })
        ],
        [state()]
      );

      const tile = lanes.running[0];
      expect(/** @type {any} */ (tile.usage).providers.codex.subtotal).toBe(
        110
      );
      expect(tile.legs).toMatchObject([
        {
          label: 'implementation · codex · gpt-5.6-terra' + suffix,
          state: 'failed',
          native: true
        }
      ]);
    }
  );

  test.each([
    {
      agent_type: 'codex-runner',
      forwarded: { runtime: 'codex', model: 'gpt-5.6-sol', effort: 'high' },
      label: 'codex-runner · codex · gpt-5.6-sol · high'
    },
    {
      agent_type: 'agy-runner',
      forwarded: { runtime: 'agy', model: 'gemini-4-pro-xhigh' },
      label: 'agy-runner · agy · gemini-4-pro-xhigh'
    },
    {
      agent_type: 'codex-runner',
      forwarded: undefined,
      label: 'codex-runner · claude · sonnet'
    }
  ])('labels a direct session delegation as $label', (row) => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            sessionActive('A-1', {
              session_observation: {
                provider: 'claude',
                delegations: [
                  {
                    agent_type: row.agent_type,
                    forwarded: row.forwarded,
                    model: 'sonnet',
                    status: 'running'
                  }
                ]
              }
            })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.running[0].legs).toMatchObject([
      { label: row.label, state: 'live', runtime: 'claude', model: 'sonnet' }
    ]);
  });

  test('adds later live and external costs after a reported Claude scope', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            sessionActive('A-1', {
              session_observation: {
                provider: 'claude',
                session_id: 'root',
                model: 'claude-opus-4-8',
                usage: {
                  input_tokens: 24,
                  output_tokens: 5,
                  total_cost_usd: 0.75
                },
                usage_legs: [
                  {
                    provider: 'claude',
                    role: 'orchestrator',
                    turn_id: 'm1',
                    model: 'claude-opus-4-8',
                    usage: { input_tokens: 15, output_tokens: 3 },
                    cost_covered: true
                  },
                  {
                    provider: 'claude',
                    role: 'orchestrator',
                    turn_id: 'm2',
                    model: 'claude-opus-4-6',
                    usage: { input_tokens: 9, output_tokens: 2 },
                    cost_covered: true
                  },
                  {
                    provider: 'claude',
                    role: 'orchestrator',
                    turn_id: 'result:reported-cost',
                    model: null,
                    usage: { total_tokens: 0, total_cost_usd: 0.75 }
                  },
                  {
                    provider: 'claude',
                    role: 'orchestrator',
                    turn_id: 'm3-live',
                    model: 'claude-sonnet-4-6',
                    usage: { input_tokens: 1_000_000 }
                  },
                  {
                    provider: 'claude',
                    role: 'subagent',
                    receipt_id: 'external-child',
                    model: 'claude-opus-4-8',
                    usage: { total_tokens: 0, total_cost_usd: 0.5 }
                  }
                ],
                delegations: []
              }
            })
          ]
        })
      ],
      [
        state({
          runner_catalog: {
            model_index: {
              opus: 'claude',
              sonnet: 'claude',
              'claude-opus-4-8': 'claude',
              'claude-sonnet-4-6': 'claude'
            },
            runners: {
              claude: {
                models: {
                  opus: {
                    id: 'claude-opus-4-8',
                    price: { input: 1, output: 2 }
                  },
                  sonnet: {
                    id: 'claude-sonnet-4-6',
                    price: { input: 3, output: 4 }
                  }
                }
              }
            }
          }
        })
      ]
    );

    expect(
      /** @type {any} */ (lanes.running[0].usage).providers.claude
        .total_cost_usd
    ).toBe(4.25);
  });

  test.each([
    [undefined, ''],
    ['high', ' · high']
  ])('projects native child usage and effort %s', (effort, suffix) => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              runner: 'codex',
              model: 'gpt-5.6-sol',
              usage: { input_tokens: 100, output_tokens: 10 },
              codex_children: [
                {
                  thread_id: 'child',
                  agent_path: '/root/unit',
                  effort,
                  model: 'gpt-5.6-terra',
                  status: 'done',
                  usage: { input_tokens: 50, output_tokens: 5 },
                  usage_segments: [
                    {
                      scope_id: 'thread:child:turn:t1:model:gpt-5.6-terra',
                      turn_id: 't1',
                      model: 'gpt-5.6-terra',
                      usage: { input_tokens: 50, output_tokens: 5 }
                    }
                  ]
                }
              ]
            }
          }
        })
      ],
      [state()]
    );

    const tile = lanes.running[0];
    expect(/** @type {any} */ (tile.usage).providers.codex.subtotal).toBe(165);
    expect(/** @type {any} */ (tile.legs)[0]).toMatchObject({
      label: 'unit · gpt-5.6-terra' + suffix,
      state: 'done',
      native: true,
      usage_included: true
    });
  });

  test('prices native child model segments and includes safe segments from a partial row', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              runner: 'codex',
              codex_children: [
                {
                  thread_id: 'child',
                  agent_path: '/root/unit',
                  model: 'model-b',
                  status: 'done',
                  usage_partial: true,
                  usage_partial_reasons: ['response_conflict'],
                  usage_segments: [
                    {
                      scope_id: 'child:model-a',
                      turn_id: 't1',
                      model: 'model-a',
                      usage: { input_tokens: 10, output_tokens: 0 }
                    },
                    {
                      scope_id: 'child:model-b',
                      turn_id: 't2',
                      model: 'model-b',
                      usage: { input_tokens: 10, output_tokens: 0 }
                    }
                  ]
                }
              ]
            }
          }
        })
      ],
      [
        state({
          runner_catalog: {
            model_index: { 'model-a': 'codex', 'model-b': 'codex' },
            runners: {
              codex: {
                models: {
                  'model-a': { id: 'model-a', price: { input: 1, output: 1 } },
                  'model-b': { id: 'model-b', price: { input: 3, output: 1 } }
                }
              }
            }
          }
        })
      ]
    );

    expect(/** @type {any} */ (lanes.running[0].legs)[0]).toMatchObject({
      usage: { input_tokens: 20, output_tokens: 0 },
      usage_included: true,
      price_usd: 0.00004,
      price_basis: 'computed'
    });
    expect(
      /** @type {any} */ (lanes.running[0].usage).providers.codex.subtotal
    ).toBe(20);
    expect(
      /** @type {any} */ (lanes.running[0].usage).providers.codex
        .partial_reasons
    ).toContain('response_conflict');
  });

  test('orders every session tile after the worker tiles by newest update', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-9',
              status: 'running',
              started_at: 50
            }
          },
          session_active: [
            sessionActive('A-1', { updated_at: 1000 }),
            sessionActive('A-2', { updated_at: 3000 })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.running.map((r) => r.id)).toEqual(['A-9', 'A-2', 'A-1']);
  });

  test('keeps worker tiles ahead of session tiles under the repo sort', () => {
    const lanes = buildLanes(
      [
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'B-1',
              status: 'running',
              started_at: 50
            }
          }
        }),
        workspace({ session_active: [sessionActive('A-1')] })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b' })],
      { running_sort: 'repo' }
    );

    expect(lanes.running.map((r) => r.id)).toEqual(['B-1', 'A-1']);
  });

  test('draws only the worker tile when the same bead is also session active', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 50
            }
          },
          session_active: [sessionActive('A-1')]
        })
      ],
      [state()]
    );

    expect(lanes.running.map((r) => [r.id, r.kind])).toEqual([
      ['A-1', undefined]
    ]);
  });

  test('keeps a session bead that also has a done entry out of the 완료 lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [sessionActive('A-1')],
          done: [{ bead_id: 'A-1', added_at: 10 }]
        })
      ],
      [state()]
    );

    expect(lanes.running.map((r) => r.id)).toEqual(['A-1']);
    expect(lanes.done).toHaveLength(0);
  });

  test('falls back to the update time when a session row has no start time', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            sessionActive('A-1', { started_at: null, updated_at: 2000 })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.running[0].started_at).toBe(2000);
  });

  test('omits both times when neither one parses', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            sessionActive('A-1', { started_at: 'nope', updated_at: null })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.running[0].started_at).toBe(undefined);
    expect(lanes.running[0].updated_at).toBe(undefined);
  });

  test('parses an ISO session time into epoch milliseconds', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            sessionActive('A-1', {
              started_at: '2026-08-24T00:00:00.000Z',
              updated_at: '2026-08-24T00:00:00.000Z'
            })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.running[0].started_at).toBe(
      Date.parse('2026-08-24T00:00:00.000Z')
    );
  });

  test('registers a session tile as 실행중 for a blocked waiting row', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_blocked_by: { 'A-2': ['A-1'] },
          session_active: [sessionActive('A-1')]
        })
      ],
      [state()]
    );

    const row = lanes.queue.find((r) => r.id === 'A-2');
    expect(row?.dependency_chips?.predecessors?.[0].label).toBe('⛓ A-1');
    expect(lanes.running[0].dependency_chips).toBe(undefined);
  });

  test('carries the session workflow snapshot onto the tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            sessionActive('A-1', {
              workflow: {
                route: 'spec_backed',
                chips: { route: 'spec_backed' }
              }
            })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.running[0].workflow?.chips?.route).toBe('spec_backed');
  });

  test('leaves the tile without a workflow when enrichment failed', () => {
    const lanes = buildLanes(
      [workspace({ session_active: [sessionActive('A-1')] })],
      [state()]
    );

    expect(lanes.running[0].workflow).toBe(null);
  });

  test('ignores session rows an older server never sends', () => {
    const lanes = buildLanes([workspace({})], [state()]);

    expect(lanes.running).toEqual([]);
  });

  /**
   * A residue disposition failure of A-1 that a newer session took over
   * (UI-68r5 §3.4): the failed attempt, the server's ownership material and
   * the session row the server no longer excludes.
   *
   * @param {Record<string, any>} [patch]
   */
  function yieldedWorkspace(patch = {}) {
    return workspace({
      attempts: {
        a1: {
          attempt_id: 'a1',
          bead_id: 'A-1',
          status: 'failed',
          cause: 'stale_work_unresolved',
          cause_detail: { summary: 'remote_branch_owner' },
          started_at: null,
          finished_at: 1000,
          bead_session_ref: ''
        }
      },
      session_ownership: {
        'A-1': {
          waits: [
            {
              owner_kind: 'session',
              owner_session_id: 'successor',
              stage: 'hold',
              registered_at: 5000
            }
          ],
          status: null,
          current_ref: null,
          conversation_session_ids: []
        }
      },
      session_active: [sessionActive('A-1', { status: 'open' })],
      ...patch
    });
  }

  test('draws the session tile without failure badge, resume, or discard while a session owns the bead', () => {
    const lanes = buildLanes([yieldedWorkspace()], [state()]);

    expect(
      lanes.running.map((tile) => ({
        id: tile.id,
        kind: tile.kind,
        failure: tile.failure ?? null,
        badges: tile.badges,
        can_resume: tile.can_resume,
        discard: tile.discard ?? null
      }))
    ).toEqual([
      {
        id: 'A-1',
        kind: 'session',
        failure: null,
        badges: [],
        can_resume: false,
        discard: null
      }
    ]);
  });

  test('draws no lane row for a yielded bead that still sits in a lane', () => {
    const lanes = buildLanes(
      [yieldedWorkspace({ queue: [{ bead_id: 'A-1', added_at: 1 }] })],
      [state()]
    );

    expect(lanes.queue.map((item) => item.id)).toEqual([]);
  });

  test('draws no serial occupant row for a yielded bead the lane still holds', () => {
    const lanes = buildLanes(
      [
        yieldedWorkspace({
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
          ],
          serial_lane_count: 1,
          lane_states: { s1: { occupied_by: ['A-1'] } }
        })
      ],
      [state()]
    );

    const serial = lanes.queue_groups[0].sublanes.serial[0];
    expect({
      occupants: serial.occupants.map((item) => item.id),
      items: serial.items.map((item) => item.id),
      running: lanes.running.map((tile) => [tile.id, tile.kind])
    }).toEqual({
      occupants: [],
      items: ['A-2'],
      running: [['A-1', 'session']]
    });
  });

  test('draws the failure tile of a bead whose snapshot carries no ownership', () => {
    const lanes = buildLanes(
      [yieldedWorkspace({ session_ownership: undefined, session_active: [] })],
      [state()]
    );

    expect(lanes.running.map((tile) => tile.badges)).toEqual([['⚠ 실패']]);
  });
});

describe('monitor 세션 정체 (UI-4xzk §6.4)', () => {
  const VIEW = {
    index: 0,
    provider: 'claude',
    session_id: 'a1b2c3d4-5e6f',
    host: 'mac-studio',
    current: true,
    locality: 'local',
    last_event_at: 1_700_000_000_000,
    resume_command: "claude --resume 'a1b2c3d4-5e6f'"
  };

  /**
   * @param {Partial<Record<string, any>>} [patch]
   */
  function sessionActive(patch = {}) {
    return {
      bead_id: 'A-1',
      title: 'title A-1',
      status: 'in_progress',
      route: 'spec_backed',
      spec_id: '',
      labels: [],
      created_at: null,
      updated_at: 2000,
      started_at: 1000,
      workflow: null,
      blocked: false,
      blocked_by: [],
      ...patch
    };
  }

  test('carries the server session_refs onto the running item', () => {
    const lanes = buildLanes(
      [
        workspace({ session_active: [sessionActive({ session_refs: [VIEW] })] })
      ],
      [state()]
    );

    expect(lanes.running[0].session_refs).toEqual([VIEW]);
  });

  test('gives the finish action to the direct session tile but not to the Worker attempt tile of the same bead', () => {
    const direct = buildLanes(
      [
        workspace({ session_active: [sessionActive({ session_refs: [VIEW] })] })
      ],
      [state()]
    );
    const claimed = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 50
            }
          },
          session_active: [sessionActive({ session_refs: [VIEW] })]
        })
      ],
      [state()]
    );

    expect(/** @type {any} */ (direct.running[0]).finish_action?.enabled).toBe(
      true
    );
    expect(claimed.running.map((r) => [r.id, r.kind])).toEqual([
      ['A-1', undefined]
    ]);
    expect(
      /** @type {any} */ (claimed.running[0]).finish_action
    ).toBeUndefined();
  });

  test('reads the server send time into a disabled 마무리 중 finish action', () => {
    const sent_at = Date.now() - 60_000;

    const lanes = buildLanes(
      [
        workspace({
          session_active: [
            sessionActive({
              session_refs: [VIEW],
              finish_sent_at: new Date(sent_at).toISOString()
            })
          ]
        })
      ],
      [state()]
    );

    expect(/** @type {any} */ (lanes.running[0]).finish_action).toMatchObject({
      enabled: false,
      label: '마무리 중',
      sent_at
    });
  });

  test('falls back to an empty list when the key is absent', () => {
    const lanes = buildLanes(
      [workspace({ session_active: [sessionActive()] })],
      [state()]
    );

    expect(lanes.running[0].session_refs).toEqual([]);
  });

  test('falls back to an empty list for a non-array session_refs', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_active: [sessionActive({ session_refs: 'claude:x@host' })]
        })
      ],
      [state()]
    );

    expect(lanes.running[0].session_refs).toEqual([]);
  });
});

describe('monitor 대기 행 route 재료 (UI-yrzu §5)', () => {
  const WORKFLOW = {
    route: 'quick_fix',
    chips: { route: 'quick_fix', route_source: 'explicit' }
  };

  test('fills a parallel waiting row from bead_workflow', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_workflow: { 'A-1': WORKFLOW }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].workflow?.chips?.route).toBe('quick_fix');
  });

  test('fills a serial waiting row from bead_workflow', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lane_count: 1,
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          bead_workflow: { 'A-1': WORKFLOW }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].workflow?.chips?.route).toBe('quick_fix');
  });

  test('fills a PR 대기 row from bead_workflow', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          bead_workflow: { 'A-1': WORKFLOW }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].workflow?.chips?.route).toBe('quick_fix');
  });

  test('leaves the row without a workflow when the server sends none', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1' }] })],
      [state()]
    );

    expect(lanes.queue[0].workflow).toBe(null);
  });
});

describe('monitor 완료 행 PR 링크', () => {
  const PR_WORKFLOW = {
    route: 'quick_fix',
    chips: {
      route: 'quick_fix',
      pr: { number: 213, url: 'https://github.com/o/r/pull/213' }
    }
  };

  test('fills the done row PR link from bead_workflow', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 1 }],
          bead_workflow: { 'A-1': PR_WORKFLOW }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].pr_number).toBe(213);
    expect(lanes.done[0].pr_url).toBe('https://github.com/o/r/pull/213');
  });

  test('leaves the done row without PR fields when the bead pinned no PR', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 1 }],
          bead_workflow: { 'A-1': { route: 'quick_fix', chips: {} } }
        })
      ],
      [state()]
    );

    expect(lanes.done[0]).not.toHaveProperty('pr_number');
    expect(lanes.done[0]).not.toHaveProperty('pr_url');
  });
});

describe('validTime (UI-yrzu §5)', () => {
  test('returns a finite number unchanged', () => {
    expect(validTime(1700000000000)).toBe(1700000000000);
  });

  test('parses a date string into epoch milliseconds', () => {
    expect(validTime('2026-08-24T00:00:00.000Z')).toBe(
      Date.parse('2026-08-24T00:00:00.000Z')
    );
  });

  test('returns null for anything that is not a time', () => {
    expect(validTime('nope')).toBe(null);
    expect(validTime(Number.NaN)).toBe(null);
    expect(validTime(null)).toBe(null);
    expect(validTime(undefined)).toBe(null);
  });
});

describe('monitor scope 겹침 파생 (UI-qm12 §5.2)', () => {
  let spec_seq = 0;

  /**
   * Each declaration reads from its OWN spec: two beads sharing a spec or a
   * plan are one plan's issues and draw no overlap chip (UI-ruwu §4).
   *
   * @param {string[]} scope
   * @param {string[]} [artifacts]
   * @returns {{ scope: string[], artifacts: string[] }}
   */
  function declared(scope, artifacts) {
    spec_seq += 1;
    return { scope, artifacts: artifacts ?? [`docs/spec-${spec_seq}.md`] };
  }

  test('prioritizes an adopted conflict over broad scope on both cards', () => {
    const snapshot = workspace({
      queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
      bead_scope: {
        'A-1': declared(['tests/']),
        'A-2': declared(['tests/a.js'])
      },
      placement_relations: {
        'A-1|A-2': { a: 'A-1', b: 'A-2', relation: 'conflict' }
      }
    });

    const lanes = buildLanes([snapshot], [state()]);

    expect(lanes.queue.map((item) => item.overlap_chips?.[0].emphasis)).toEqual(
      ['priority', 'priority']
    );
  });

  test('gives a running and a waiting bead each other as an overlap chip', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 10
            }
          },
          bead_scope: {
            'A-1': declared(['server/worker']),
            'A-2': declared(['server/worker/queue-store.js'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].overlap_chips).toEqual([
      {
        id: 'A-2',
        title: 'A-2',
        location_label: '#1',
        prefixes: ['server/worker/queue-store.js'],
        root_dir: WS_A
      }
    ]);
    expect(lanes.queue[0].overlap_chips?.[0].location_label).toBe('실행중');
  });

  test('compares a quick_fix bead declaring scope without any artifact', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: {
            'A-1': { scope: ['server/worker/'], artifacts: [] },
            'A-2': declared(['server/worker/queue-store.js'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].overlap_chips?.[0].id).toBe('A-2');
    expect(lanes.queue[0].scope_state).toBe('declared');
  });

  test('compares a waiting bead with a runnable candidate', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          runnable: [
            runnable('A-9', { spec_id: 'docs/x.md', scope: ['app/views'] })
          ],
          bead_scope: { 'A-1': declared(['app/views/monitor/index.js']) }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].overlap_chips?.[0]).toEqual({
      id: 'A-1',
      title: 'A-1',
      location_label: '#1',
      prefixes: ['app/views/monitor/index.js'],
      root_dir: WS_A
    });
    expect(lanes.queue[0].overlap_chips?.[0].location_label).toBe('실행가능');
  });

  test('labels a serial member by its lane and position', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          bead_scope: {
            'A-1': declared(['server/worker']),
            'A-2': declared(['server/worker'])
          }
        })
      ],
      [state()]
    );

    const parallel = lanes.queue.find((item) => item.id === 'A-2');
    expect(parallel?.overlap_chips?.[0].location_label).toBe('s1 #1');
  });

  test('skips a pair when either declaration is empty', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: {
            'A-1': declared(['server/worker']),
            'A-2': declared([])
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].overlap_chips).toBeUndefined();
    expect(lanes.queue[1].overlap_chips).toBeUndefined();
  });

  test('skips a pair reading the same spec (UI-ruwu §4)', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: {
            'A-1': declared(['server/worker'], ['docs/shared.md']),
            'A-2': declared(['server/worker'], ['docs/shared.md'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].overlap_chips).toBeUndefined();
    expect(lanes.queue[1].overlap_chips).toBeUndefined();
  });

  test('skips a pair reading the same plan under different specs (UI-ruwu §4)', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: {
            'A-1': declared(['server/worker'], ['docs/a.md', 'plans/p.md']),
            'A-2': declared(['server/worker'], ['docs/b.md', 'plans/p.md'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].overlap_chips).toBeUndefined();
    expect(lanes.queue[1].overlap_chips).toBeUndefined();
  });

  test('keeps a pair reading different specs and plans (UI-ruwu §4)', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: {
            'A-1': declared(['server/worker'], ['docs/a.md', 'plans/p.md']),
            'A-2': declared(['server/worker'], ['docs/b.md', 'plans/q.md'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].overlap_chips?.map((chip) => chip.id)).toEqual([
      'A-2'
    ]);
  });

  test('skips a runnable candidate sharing a plan with a waiting bead (UI-ruwu §4)', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          runnable: [
            runnable('A-9', {
              spec_id: 'docs/x.md',
              plan_path: 'plans/p.md',
              scope: ['app/views']
            })
          ],
          bead_scope: {
            'A-1': declared(
              ['app/views/monitor/index.js'],
              ['docs/y.md', 'plans/p.md']
            )
          }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].overlap_chips).toBeUndefined();
    expect(lanes.queue[0].overlap_chips).toBeUndefined();
  });

  test('skips two runnable candidates reading one spec despite blank admission spec ids (UI-ruwu §4)', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-8', { spec_id: '', scope: ['app/views'] }),
            runnable('A-9', { spec_id: '', scope: ['app/views/monitor'] })
          ],
          bead_scope: {
            'A-8': declared(['app/views'], ['docs/shared.md']),
            'A-9': declared(['app/views/monitor'], ['docs/shared.md'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].overlap_chips).toBeUndefined();
    expect(lanes.runnable[1].overlap_chips).toBeUndefined();
  });

  test('keeps two runnable candidates reading different specs despite blank admission spec ids', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-8', { spec_id: '', scope: ['app/views'] }),
            runnable('A-9', { spec_id: '', scope: ['app/views/monitor'] })
          ],
          bead_scope: {
            'A-8': declared(['app/views'], ['docs/a.md']),
            'A-9': declared(['app/views/monitor'], ['docs/b.md'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].overlap_chips?.map((chip) => chip.id)).toEqual([
      'A-9'
    ]);
    expect(lanes.runnable[1].overlap_chips?.map((chip) => chip.id)).toEqual([
      'A-8'
    ]);
  });

  test('marks a read declaration with no items as missing', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: {
            'A-1': declared(['server/worker']),
            'A-2': declared([])
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue.map((item) => item.scope_state)).toEqual([
      'declared',
      'missing'
    ]);
  });

  test('marks a runnable candidate with a spec but no scope as missing', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-9', { spec_id: 'docs/x.md', scope: [] })],
          bead_scope: {}
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].scope_state).toBe('missing');
  });

  test('marks a spec-less runnable candidate with an empty scope as missing', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-9', { route: 'quick_fix', spec_id: '', scope: [] })
          ],
          bead_scope: {}
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].scope_state).toBe('missing');
  });

  test('says nothing about a runnable candidate carrying no scope field', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-9', { route: 'quick_fix', spec_id: '' })],
          bead_scope: {}
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].scope_state).toBeUndefined();
  });

  test('says nothing about a bead whose read failed', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1' }], bead_scope: { 'A-1': null } })],
      [state()]
    );

    expect(lanes.queue[0].scope_state).toBeUndefined();
  });

  test('never compares beads of different repos', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_scope: { 'A-1': declared(['server/worker']) }
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-1' }],
          bead_scope: { 'B-1': declared(['server/worker']) }
        })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })]
    );

    expect(lanes.queue.map((item) => item.overlap_chips)).toEqual([
      undefined,
      undefined
    ]);
  });

  test('gives a PR 대기 bead and a waiting bead each other as an overlap chip', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          pr_wait: [{ bead_id: 'A-1' }],
          bead_scope: {
            'A-1': declared(['server/worker']),
            'A-2': declared(['server/worker/queue-store.js'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].overlap_chips?.[0].id).toBe('A-2');
    expect(lanes.queue[0].overlap_chips?.[0].location_label).toBe('PR 대기');
  });

  test('marks a PR 대기 bead whose read declaration is empty as missing', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          bead_scope: { 'A-1': declared([]) }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].scope_state).toBe('missing');
  });

  test('never gives a bead standing in two lanes itself as an overlap', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              kind: 'review_session',
              status: 'running',
              started_at: 1
            }
          },
          bead_scope: { 'A-1': declared(['server/worker']) }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].id).toBe('A-1');
    expect(lanes.running[0].overlap_chips).toBeUndefined();
    expect(lanes.pr_wait[0].overlap_chips).toBeUndefined();
  });

  test('names a bead standing in two lanes once on a third card', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          pr_wait: [{ bead_id: 'A-1' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              kind: 'review_session',
              status: 'running',
              started_at: 1
            }
          },
          bead_scope: {
            'A-1': declared(['server/worker']),
            'A-2': declared(['server/worker/queue-store.js'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].overlap_chips?.map((chip) => chip.id)).toEqual([
      'A-1'
    ]);
  });

  test('copies the overlap verdict onto every card of the same bead', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          pr_wait: [{ bead_id: 'A-1' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              kind: 'review_session',
              status: 'running',
              started_at: 1
            }
          },
          bead_scope: {
            'A-1': declared(['server/worker']),
            'A-2': declared(['server/worker/queue-store.js'])
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].overlap_chips?.map((chip) => chip.id)).toEqual([
      'A-2'
    ]);
    expect(lanes.pr_wait[0].overlap_chips?.map((chip) => chip.id)).toEqual([
      'A-2'
    ]);
  });

  test('copies the scope_state onto every card of the same bead', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              kind: 'review_session',
              status: 'running',
              started_at: 1
            }
          },
          bead_scope: { 'A-1': declared([]) }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].scope_state).toBe('missing');
    expect(lanes.pr_wait[0].scope_state).toBe('missing');
  });

  test('derives nothing from a snapshot without the bead_scope key', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          runnable: [
            runnable('A-9', { spec_id: 'docs/x.md', scope: ['server/worker'] })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].overlap_chips).toBeUndefined();
    expect(lanes.runnable[0].scope_state).toBeUndefined();
  });
});

describe('monitor runnable complex_reason projection (UI-7nhi §3)', () => {
  test('carries the server judgement onto the runnable item', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              complex_reason: 'hard_diagnosis+invariant_reasoning'
            })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].complex_reason).toBe(
      'hard_diagnosis+invariant_reasoning'
    );
  });

  test('leaves the field off a row whose judgement is an empty string', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1', { complex_reason: '' })] })],
      [state()]
    );

    expect(lanes.runnable[0].complex_reason).toBeUndefined();
  });

  test('leaves the field off a row carrying a non-string judgement', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', { complex_reason: /** @type {any} */ (7) })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].complex_reason).toBeUndefined();
  });

  test('leaves the field off a legacy row from a server that sends no judgement', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect(lanes.runnable[0].complex_reason).toBeUndefined();
  });
});

const EXECUTION_DEFAULTS = {
  supported: true,
  schema_version: 1,
  source_commit: 'abc',
  digest: 'd',
  session: { impl_runtime: 'claude' },
  orchestration: {
    runtime: 'claude',
    model: 'sonnet',
    model_id: 'claude-sonnet',
    effort: null,
    speed: null
  }
};

/**
 * A projection whose implementation defaults are ROUTE-CONDITIONAL
 * (`quick_fix → main`), so the resolved route is visible in the worker chip.
 */
const ROUTED_EXECUTION_DEFAULTS = {
  supported: true,
  schema_version: 1,
  session: {
    implementation: {
      default: {
        dispatch: 'delegated',
        runtime: 'inherit',
        model: 'auto',
        effort: 'auto',
        speed: 'default'
      },
      route_defaults: { quick_fix: { dispatch: 'main' } }
    }
  },
  orchestration: {
    runtime: 'claude',
    model: 'sonnet',
    model_id: 'claude-sonnet',
    effort: null,
    speed: null
  }
};

const MERGE_SHA = 'a'.repeat(40);

describe('candidate facts parity', () => {
  test.each([
    'defaults',
    'one pin',
    'released predecessor',
    'blocked without ids'
  ])('projects identical card materials from both sources: %s', (scenario) => {
    const now = Date.now();
    const blocked_without_ids = scenario === 'blocked without ids';
    const blocked_by = blocked_without_ids ? [] : ['A-2'];
    const exec_pins =
      scenario === 'one pin' ? { orchestration_model: 'opus' } : {};
    const release_info =
      scenario === 'released predecessor'
        ? {
            released_by: [
              { id: 'A-9', closed_at: now - 86400000, foreign: false }
            ],
            last_released_at: now - 86400000
          }
        : undefined;
    const metadata = {
      route: 'spec_backed',
      spec_review: `codex@${'a'.repeat(40)}`,
      ...(blocked_without_ids ? {} : { awaiting_user: 'spec_review_stale' }),
      session_preferred_reason: 'user_feedback_loop',
      ...exec_pins
    };
    const issue = {
      id: 'A-1',
      title: 'same bead',
      status: 'open',
      description: 'body',
      spec_id: 'docs/a.md',
      labels: ['session-preferred', 'spec-after-blocker'],
      metadata,
      blocked_info: { blockers: blocked_by },
      release_info,
      dependents_info: { count: 1, ids: ['A-3'] }
    };
    const queue_store = createWorkerQueueStore();
    queue_store.set(/** @type {any} */ (workspace()));
    const adapter = createWorkspaceAdapter({
      queueStore: queue_store,
      issueStores: {
        snapshotFor: (/** @type {string} */ key) =>
          key === 'tab:worker:blocked' ? [issue] : []
      },
      getWorkspacePath: () => WS_A
    });
    const input = adapter.read({
      candidate_sort: normalizeCandidateSort(null)
    });
    const states = [
      state({
        execution_defaults: ROUTED_EXECUTION_DEFAULTS,
        runner_catalog: { runtimes: {} },
        session_defaults: {}
      })
    ];
    const server_row = runnable('A-1', {
      title: issue.title,
      route: 'spec_backed',
      spec_state: 'published',
      has_description: true,
      awaiting_user: !blocked_without_ids,
      ...(blocked_without_ids
        ? { blocked_without_ids: true }
        : { awaiting_user_reason: '사용자 리뷰 필요: spec_review_stale' }),
      worker_ineligible: false,
      session_preferred_reason: 'user_feedback_loop',
      spec_after_blocker: !blocked_without_ids,
      blocked: true,
      blocked_by,
      labels: issue.labels,
      published: true,
      exec_pins,
      release_info,
      dependents_info: issue.dependents_info
    });

    const observed = buildLanes(input.workspaces, states).runnable[0];
    const server = buildLanes([workspace({ runnable: [server_row] })], states)
      .runnable[0];

    for (const key of [
      'queue_placeable',
      'route_ok',
      'placement_spec',
      'session_preferred',
      'session_preferred_reason',
      'spec_after_blocker',
      'reason',
      'exec_chips',
      'dependency_chips'
    ]) {
      expect(/** @type {any} */ (observed)[key], key).toEqual(
        /** @type {any} */ (server)[key]
      );
    }
    expect(observed.reason).toBe(
      blocked_without_ids ? '🔒 blocked' : '사용자 리뷰 필요: spec_review_stale'
    );
    expect(observed.reason).not.toContain('대기 큐에 넣을 수 없습니다');
    expect(observed.exec_chips?.orchestration?.pinned).toBe(
      scenario === 'one pin'
    );
    expect(observed.exec_chips?.worker?.pinned).toBe(false);
    if (scenario === 'one pin') {
      expect(observed.exec_chips?.orchestration?.title).toContain(
        '이슈 핀 — 레포 기본값과 다름'
      );
      expect(observed.exec_chips?.worker?.title).not.toContain(
        '이슈 핀 — 레포 기본값과 다름'
      );
    }
    if (release_info) {
      expect(observed.dependency_chips?.released?.[0].label).toContain('🔓');
    }
    adapter.destroy();
  });

  test('marks a stale waiting admission separately from its reason', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          admission: { 'A-1': { stale: true, reason: 'spec_review_stale' } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].rereview_required).toBe(true);
    expect(lanes.queue[0].reason).toBe('');
  });
});

describe('lane model worker group values (UI-4tud §4.3)', () => {
  test('counts running attempts against the repo slot cap', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 10
            },
            t2: {
              attempt_id: 't2',
              bead_id: 'A-2',
              status: 'running',
              started_at: 20
            }
          }
        })
      ],
      [state({ slots: 1 })],
      { groups: 'all' }
    );

    expect([
      lanes.queue_groups[0].live_count,
      lanes.queue_groups[0].over_cap
    ]).toEqual([2, true]);
  });

  test('leaves paused and failed tiles out of the live count', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: { attempt_id: 't1', bead_id: 'A-1', status: 'paused' },
            t2: { attempt_id: 't2', bead_id: 'A-2', status: 'failed' }
          }
        })
      ],
      [state({ slots: 2 })],
      { groups: 'all' }
    );

    expect([
      lanes.queue_groups[0].live_count,
      lanes.queue_groups[0].over_cap
    ]).toEqual([0, false]);
  });

  test('carries the merge queue positions and driver state on the group', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          merge_queue: [
            { bead_id: 'A-1', resolution: { state: 'ready' }, authority: 'ui' },
            { bead_id: 'A-2', continuation_action: { continuation: null } }
          ],
          merge_queue_state: {
            active: 'A-1',
            failures: { 'A-2': 'boom' },
            waiting: { bead_id: 'A-2', reason: '충돌 해소 대기' }
          }
        })
      ],
      [state()],
      { groups: 'all' }
    );

    const merge = lanes.queue_groups[0].merge;
    expect([
      merge.positions.get('A-1'),
      merge.positions.get('A-2'),
      merge.resolutions.get('A-1'),
      merge.authorities.get('A-1'),
      merge.continuations.get('A-2'),
      merge.state.active,
      merge.state.failures,
      merge.state.waiting,
      merge.running
    ]).toEqual([
      1,
      2,
      { state: 'ready' },
      'ui',
      { continuation: null },
      'A-1',
      { 'A-2': 'boom' },
      { bead_id: 'A-2', reason: '충돌 해소 대기' },
      true
    ]);
  });

  test('counts an auto-merge skip only while the recorded head still stands', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          auto_merge_skips: {
            'A-1': { head_sha: 'h1', reason: 'verify_failed', at: 1 },
            'A-2': { head_sha: 'old', reason: 'verify_failed', at: 1 }
          },
          pr_observations: {
            'A-1': { pr: { head_sha: 'h1' } },
            'A-2': { pr: { head_sha: 'h2' } }
          }
        })
      ],
      [state()],
      { groups: 'all' }
    );

    expect(lanes.queue_groups[0].merge.auto_excluded).toEqual(['A-1']);
  });

  test.each(['claude', 'agy'])(
    'sums the completed %s lane usage into the group token total',
    (runner) => {
      const lanes = buildLanes(
        [
          workspace({
            done: [{ bead_id: 'A-1', added_at: 5 }],
            attempts: {
              t1: {
                attempt_id: 't1',
                bead_id: 'A-1',
                status: 'succeeded',
                runner,
                usage: { input_tokens: 10, output_tokens: 20 }
              }
            }
          })
        ],
        [state()],
        { groups: 'all' }
      );

      expect(lanes.queue_groups[0].token_total).toEqual([
        expect.objectContaining({
          provider: runner,
          label: `${runner === 'claude' ? 'Claude' : 'agy'} τ 30 · 단가 없음`
        })
      ]);
    }
  );

  test('reports no token total when no completed row reported usage', () => {
    const lanes = buildLanes([workspace()], [state()], { groups: 'all' });

    expect(lanes.queue_groups[0].token_total).toBeNull();
  });

  test('projects the durable cleanup failures onto the group', () => {
    const lanes = buildLanes(
      [
        workspace({
          cleanup_failed: {
            'A-1': {
              step: 'branch_cleanup',
              reason: 'push rejected',
              at: 42,
              detail: 'detail',
              retry_count: 2,
              failure_code: 'push_rejected'
            }
          }
        })
      ],
      [state()],
      { groups: 'all' }
    );

    expect(lanes.queue_groups[0].cleanup_failures).toEqual([
      {
        bead_id: 'A-1',
        step: 'branch_cleanup',
        reason: 'push rejected',
        at: 42,
        detail: 'detail',
        output_tail: undefined,
        log_path: undefined,
        retry_count: 2,
        failure_code: 'push_rejected',
        pair: expect.objectContaining({
          resolve_action: true,
          pair_anchor: 'merge'
        })
      }
    ]);
  });

  // UI-i60a §1: `post_merge_jobs` is the first closure step, so the Monitor
  // mirror offers the same resume it offers the other closure steps.
  test('offers the cleanup resume for a stop at post_merge_jobs', () => {
    const lanes = buildLanes(
      [
        workspace({
          cleanup_failed: {
            'A-1': {
              step: 'post_merge_jobs',
              reason: 'post_merge_job_failed',
              at: 42
            }
          }
        })
      ],
      [state()],
      { groups: 'all' }
    );

    expect(lanes.queue_groups[0].cleanup_failures[0].step).toBe(
      'post_merge_jobs'
    );
  });

  test('passes the declared base and repo operations through to the group', () => {
    const lanes = buildLanes(
      [
        workspace({
          declared_base: 'main',
          repo_operations: [{ operation_id: 'op-1', kind: 'deploy' }]
        })
      ],
      [state()],
      { groups: 'all' }
    );

    expect([
      lanes.queue_groups[0].declared_base,
      lanes.queue_groups[0].repo_operations
    ]).toEqual(['main', [{ operation_id: 'op-1', kind: 'deploy' }]]);
  });

  test('adds snapshot titles to the operation subjects that have them', () => {
    const subjects = [
      { bead_id: 'A-1', merged_sha: 'a'.repeat(40) },
      { bead_id: 'A-2', merged_sha: 'b'.repeat(40) }
    ];

    const lanes = buildLanes(
      [
        workspace({
          bead_titles: { 'A-1': '배포 설정 정리' },
          repo_operations: [{ operation_id: 'op-1', kind: 'deploy', subjects }]
        })
      ],
      [state()],
      { groups: 'all' }
    );

    expect(lanes.queue_groups[0].repo_operations[0].subjects).toEqual([
      { bead_id: 'A-1', merged_sha: 'a'.repeat(40), title: '배포 설정 정리' },
      { bead_id: 'A-2', merged_sha: 'b'.repeat(40) }
    ]);
  });
});

describe('lane model group retention (UI-4tud §4.3)', () => {
  const only_running = workspace({
    attempts: {
      t1: { attempt_id: 't1', bead_id: 'A-1', status: 'running', started_at: 1 }
    }
  });
  const only_pr_wait = workspace({ pr_wait: [{ bead_id: 'A-1' }] });
  const only_done = workspace({ done: [{ bead_id: 'A-1', added_at: 1 }] });
  const only_repo_ops = workspace({
    repo_operations: [{ operation_id: 'op-1', kind: 'deploy' }]
  });

  /** @type {Array<{ label: string, ws: Record<string, any> }>} */
  const cases = [
    { label: 'running', ws: only_running },
    { label: 'pr_wait', ws: only_pr_wait },
    { label: 'done', ws: only_done },
    { label: 'repo_operations', ws: only_repo_ops }
  ];
  for (const { label, ws } of cases) {
    test(`keeps one group per state row with groups all (${label} only)`, () => {
      const lanes = buildLanes([ws], [state()], { groups: 'all' });

      expect(lanes.queue_groups.map((group) => group.root_dir)).toEqual([WS_A]);
    });

    test(`retains only live slot usage among otherwise empty groups (${label})`, () => {
      const lanes = buildLanes([ws], [state()]);

      expect(lanes.queue_groups.map((group) => group.root_dir)).toEqual(
        label === 'running' ? [WS_A] : []
      );
    });
  }
});

describe('lane model running tile worker fields (UI-4tud §4.3)', () => {
  test('carries the failed tile discard, conflict and base facts', () => {
    const lanes = buildLanes(
      [
        workspace({
          declared_base: 'main',
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'verify_failed',
              conflict_resolution: true,
              target_base: 'release',
              finished_at: 9
            }
          }
        })
      ],
      [state()]
    );

    const tile = lanes.running[0];
    expect([
      tile.conflict_resolution,
      tile.base_exception,
      !!tile.discard
    ]).toEqual([true, '→ release', true]);
  });

  test('inherits conflict resolution through the resumed attempt chain', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t0: {
              attempt_id: 't0',
              bead_id: 'A-1',
              status: 'paused',
              conflict_resolution: true
            },
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 5,
              resumed_from: 't0'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].conflict_resolution).toBe(true);
  });

  test('projects the quick_fix landing progress onto the running tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 5,
              quickfix_lane: true,
              quickfix_landing: {
                cursor: 'branch_cleanup',
                head_sha: MERGE_SHA,
                reason: null
              }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].landing).toEqual(
      expect.objectContaining({ step: 'branch', active: true, failed: false })
    );
  });

  test('omits the landing key on a tile with no landing material', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 5
            }
          }
        })
      ],
      [state()]
    );

    expect(Object.hasOwn(lanes.running[0], 'landing')).toBe(false);
  });
});

describe('lane model session done rows (UI-4tud §4.3)', () => {
  test('includes closed rows from the selected boundary onward once per bead', () => {
    const source = workspace({
      done: [{ bead_id: 'A-1', added_at: 120 }],
      session_done: [
        { id: 'A-1', done_at: 110 },
        { id: 'A-2', done_at: 100 },
        { id: 'A-3', done_at: 99 }
      ]
    });

    const lanes = buildLanes([source], [state()], { done_since: 100 });

    expect(lanes.done.map((row) => row.id)).toEqual(['A-1', 'A-2']);
  });

  test('merges session rows into the completed lane by done_at desc', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [
            { bead_id: 'A-1', added_at: 100 },
            { bead_id: 'A-3', added_at: 900 }
          ],
          session_done: [
            {
              id: 'A-2',
              title: '세션이 끝낸 일',
              done_at: 500,
              badges: ['세션 작업'],
              work_kind: 'session'
            }
          ]
        })
      ],
      [state()]
    );

    expect(lanes.done.map((row) => row.id)).toEqual(['A-3', 'A-2', 'A-1']);
  });

  test('carries the session row badge and repo coordinate', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_done: [
            { id: 'A-2', title: '세션', done_at: 5, badges: ['세션 작업'] }
          ]
        })
      ],
      [state()]
    );

    expect([
      lanes.done[0].badges,
      lanes.done[0].root_dir,
      lanes.done[0].lane
    ]).toEqual([['세션 작업'], WS_A, 'done']);
  });

  test('drops a session row whose bead already stands in another lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          session_done: [{ id: 'A-2', title: '세션', done_at: 5 }]
        })
      ],
      [state()]
    );

    expect(lanes.done).toEqual([]);
  });
});

describe('lane model candidate eligibility (UI-4tud §4.2)', () => {
  test('places an eligible observation row without making it draggable', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              observation: true,
              route: 'spec_backed',
              spec_state: 'published',
              has_description: true,
              awaiting_user: false,
              worker_ineligible: false
            })
          ]
        })
      ],
      [state()]
    );

    expect([
      lanes.runnable[0].draggable,
      lanes.runnable[0].queue_placeable
    ]).toEqual([false, true]);
  });

  test('places a worker-ineligible observation row (UI-lbm5 §4.2)', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              observation: true,
              route: 'spec_backed',
              spec_state: 'published',
              has_description: true,
              awaiting_user: false,
              worker_ineligible: true
            })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].queue_placeable).toBe(true);
  });

  test('refuses placement for an ineligible observation row', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              observation: true,
              route: 'spec_backed',
              spec_state: 'draft',
              has_description: true,
              awaiting_user: false,
              worker_ineligible: false
            })
          ]
        })
      ],
      [state()]
    );

    expect([
      lanes.runnable[0].draggable,
      lanes.runnable[0].queue_placeable
    ]).toEqual([false, false]);
  });

  test('makes a ready Monitor row draggable and placeable', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              route: 'spec_backed',
              spec_state: 'published',
              has_description: false,
              awaiting_user: false,
              worker_ineligible: false
            })
          ]
        })
      ],
      [state()]
    );

    expect([
      lanes.runnable[0].draggable,
      lanes.runnable[0].queue_placeable
    ]).toEqual([true, true]);
  });

  test('keeps an unready Monitor row fixed and unplaceable', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              route: 'spec_backed',
              spec_state: 'draft',
              has_description: false,
              awaiting_user: false,
              worker_ineligible: false
            })
          ]
        })
      ],
      [state()]
    );

    expect([
      lanes.runnable[0].draggable,
      lanes.runnable[0].queue_placeable,
      lanes.runnable[0].reason
    ]).toEqual([false, false, '']);
  });

  test('keeps a legacy server row draggable and placeable', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect([
      lanes.runnable[0].draggable,
      lanes.runnable[0].queue_placeable
    ]).toEqual([true, true]);
  });

  test('joins the blocked observation before the admission badge', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1', { blocked_without_ids: true })],
          admission: { 'A-1': { reason: 'not_ready:A-9', at: 1 } }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].reason).toBe('🔒 blocked · ⛔ not_ready (A-9)');
  });

  test('says another owner is at work instead of the claimed status code', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          admission: { 'A-1': { reason: 'not_ready:in_progress', at: 1 } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe('⛔ 다른 담당이 진행 중');
  });

  test('keeps the admission badge alone when the row carries no reason', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1')],
          admission: { 'A-1': { reason: 'not_ready', at: 1 } }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].reason).toBe('⛔ not_ready');
  });

  test('leaves a prerequisite admission without a row reason (UI-0bvr §4.1)', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          admission: {
            'A-1': {
              reason: 'prerequisite_unmet',
              at: 1,
              blockers: [{ id: 'B-2', rig: 'repo-b', status: 'in_progress' }]
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe('');
  });

  test('draws no refusal badge for a prerequisite record without blockers', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': [] },
          admission: { 'A-1': { reason: 'prerequisite_unmet', at: 1 } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe('');
  });

  test('names the previous window cleanup on the queue row', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          admission: { 'A-1': { reason: 'prior_window_active', at: 1 } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe('이전 창 정리 대기');
  });

  test('shows the delayed window evidence and action on the queue row', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          admission: {
            'A-1': {
              reason: 'prior_window_active',
              at: 300000,
              window: { cause: 'query_failed', pane_id: 'wX:pC1' }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe(
      '이전 창 정리 대기 · 이전 창의 상태를 조회하지 못했습니다. · wX:pC1 · Herdr 연결을 확인해 주세요.'
    );
  });

  test('keeps only the open admission blockers on the queue row chips', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['A-7'] },
          admission: {
            'A-1': {
              reason: 'prerequisite_unmet',
              at: 1,
              blockers: [
                { id: 'A-7', rig: null, status: 'open' },
                { id: 'B-2', rig: 'repo-b', status: 'in_progress' }
              ]
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].blocked_by).toEqual(['A-7']);
  });

  test('releases an admission blocker the open list no longer carries', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['A-7'] },
          admission: {
            'A-1': {
              reason: 'prerequisite_unmet',
              at: 1,
              blockers: [
                { id: 'A-7', rig: null, status: 'open' },
                { id: 'B-2', rig: 'repo-b', status: 'in_progress' }
              ]
            }
          }
        })
      ],
      [state()]
    );

    expect(
      lanes.queue[0].dependency_chips?.released?.map((chip) => chip.id)
    ).toEqual(['B-2']);
  });

  test('drops the chain badge when the open prerequisite list is empty', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': [] },
          admission: {
            'A-1': {
              reason: 'prerequisite_unmet',
              at: 1,
              blockers: [{ id: 'A-7', rig: null, status: 'open' }]
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe('');
    expect(
      lanes.queue[0].dependency_chips?.released?.map((chip) => chip.id)
    ).toEqual(['A-7']);
  });

  test('draws no badge for a serial lane head refusal', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
          ],
          admission: { 'A-2': { reason: 'serial_lane_not_head', at: 1 } }
        })
      ],
      [state()]
    );

    expect(lanes.queue.find((item) => item.id === 'A-2')?.reason).toBe('');
  });

  test('marks an admitted stale receipt as a re-review, not a refusal', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1')],
          admission: {
            'A-1': { reason: 'spec_review_stale', at: 1, stale: true }
          }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].rereview_required).toBe(true);
    expect(lanes.runnable[0].reason).toBe('');
  });

  test('carries the session-preferred advisory onto the candidate row', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              session_preferred_reason: 'user_feedback_loop'
            })
          ]
        })
      ],
      [state()]
    );

    expect([
      lanes.runnable[0].session_preferred,
      lanes.runnable[0].session_preferred_reason
    ]).toEqual([true, 'user_feedback_loop']);
  });

  test('carries the 스펙 대기 judgement onto the candidate row', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1', { spec_after_blocker: true })]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].spec_after_blocker).toBe(true);
  });

  test('leaves a row without the judgement carrying no spec-after-blocker key', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect(Object.hasOwn(lanes.runnable[0], 'spec_after_blocker')).toBe(false);
  });

  test('leaves a row without the advisory carrying no session-preferred key', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect(Object.hasOwn(lanes.runnable[0], 'session_preferred')).toBe(false);
  });
});

describe('lane model candidate chain released key (UI-f2sy §6.2)', () => {
  test('orders candidates by the last release like the Worker adapter rows', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', { release_info: { last_released_at: 100 } }),
            runnable('A-2', { release_info: { last_released_at: 300 } }),
            runnable('A-3')
          ]
        })
      ],
      [state()],
      { candidate_chain: { chain: [{ key: 'released', dir: 'desc' }] } }
    );

    expect(lanes.runnable.map((item) => item.id)).toEqual([
      'A-2',
      'A-1',
      'A-3'
    ]);
  });
});

describe('lane model candidate release chips (UI-d13v §5.3)', () => {
  test('draws every released chip in the window, newest first', () => {
    const now = Date.now();
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              release_info: {
                released_by: [
                  { id: 'A-7', closed_at: now - 1000 },
                  { id: 'A-8', closed_at: now - 10 },
                  { id: 'A-9', closed_at: now - 500 }
                ]
              }
            })
          ]
        })
      ],
      [state()]
    );

    const released = lanes.runnable[0].dependency_chips?.released || [];
    expect(released.map((chip) => chip.label)).toEqual([
      '🔓 A-8',
      '🔓 A-9',
      '🔓 A-7'
    ]);
  });

  test('drops a released fact that fell outside the seven day window', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              release_info: {
                released_by: [
                  { id: 'A-7', closed_at: Date.now() - 8 * 86400000 }
                ]
              }
            })
          ]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].dependency_chips).toBeUndefined();
  });

  test('draws one dependents chip per id the candidate row carries', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              dependents_info: { count: 2, ids: ['A-3', 'A-2'] }
            })
          ]
        })
      ],
      [state()]
    );

    expect(
      lanes.runnable[0].dependency_chips?.dependents?.map((chip) => chip.label)
    ).toEqual(['→ A-2', '→ A-3']);
  });

  test('keeps distinct relationships once per target on both completion rows', () => {
    const now = Date.now();
    const relations = [
      { id: 'A-3', predecessor: true, root_dir: WS_A },
      { id: 'B-1', dependent: true, discovered: true, root_dir: WS_B },
      { id: 'B-2', discovered: true, root_dir: WS_B },
      { id: 'A-4', released_at: now, root_dir: WS_A },
      { id: 'A-5', released_at: now - 8 * 86400000, root_dir: WS_A }
    ];

    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: now }],
          session_done: [
            { id: 'A-2', done_at: now },
            { id: 'A-6', done_at: now - 1 }
          ],
          done_relations: { 'A-1': relations, 'A-2': relations }
        })
      ],
      [state()]
    );

    for (const item of lanes.done.slice(0, 2)) {
      expect(item.dependency_chips).toMatchObject({
        predecessors: [{ label: '⛓ A-3', root_dir: WS_A, openable: true }],
        dependents: [
          { label: '→ 파생 B-1', root_dir: WS_B, openable: true },
          { label: '파생 B-2', root_dir: WS_B, openable: true }
        ],
        released: [{ label: '🔓 A-4', root_dir: WS_A, openable: true }]
      });
    }
    expect(lanes.done[2].dependency_chips).toBeUndefined();
  });

  test('draws the dependents chips on all four lanes (UI-8x90 §4.4)', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          pr_wait: [{ bead_id: 'A-4' }],
          runnable: [runnable('A-3')],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-2',
              status: 'running',
              started_at: 10
            }
          },
          bead_dependents: {
            'A-1': { ids: ['A-8'] },
            'A-2': { ids: ['A-8'] },
            'A-3': { ids: ['A-8'] },
            'A-4': { ids: ['A-8'] }
          }
        })
      ],
      [state()]
    );

    const labels = [
      lanes.queue[0],
      lanes.running[0],
      lanes.runnable[0],
      lanes.pr_wait[0]
    ].map((item) => item.dependency_chips?.dependents?.[0]?.label);

    expect(labels).toEqual(['→ A-8', '→ A-8', '→ A-8', '→ A-8']);
  });

  test('stands the dependents chip on a row with no predecessor', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': [] },
          bead_dependents: { 'A-1': { ids: ['A-8'] } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].dependency_chips?.predecessors).toBeUndefined();
    expect(
      lanes.queue[0].dependency_chips?.dependents?.map((chip) => chip.id)
    ).toEqual(['A-8']);
  });

  test('unions the queue decoration with the candidate row material', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1', { dependents_info: { ids: ['A-9'] } })],
          bead_dependents: { 'A-1': { ids: ['A-8'] } }
        })
      ],
      [state()]
    );

    expect(
      lanes.runnable[0].dependency_chips?.dependents?.map((chip) => chip.id)
    ).toEqual(['A-8', 'A-9']);
  });

  test('keeps the candidate material when the decoration is empty', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-1', { dependents_info: { ids: ['A-9'] } })],
          bead_dependents: { 'A-1': { ids: [] } }
        })
      ],
      [state()]
    );

    expect(
      lanes.runnable[0].dependency_chips?.dependents?.map((chip) => chip.id)
    ).toEqual(['A-9']);
  });

  test('prefers the owner the server named for a follow-up', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_dependents: {
            'A-1': { ids: ['B-9'], root_dirs: { 'B-9': WS_B } }
          }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.dependents?.[0];
    expect(chip?.openable).toBe(true);
    expect(chip?.root_dir).toBe(WS_B);
  });

  test('gives a same-repo follow-up outside every lane the card own repo', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_dependents: { 'A-1': { ids: ['A-8'] } }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.dependents?.[0];
    expect(chip?.openable).toBe(true);
    expect(chip?.root_dir).toBe(WS_A);
  });

  test('falls back to the location map for a foreign follow-up', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_dependents: { 'A-1': { ids: ['B-9'] } }
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-9' }]
        })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })]
    );

    expect(lanes.queue[0].dependency_chips?.dependents?.[0].root_dir).toBe(
      WS_B
    );
  });

  test('leaves a foreign follow-up of unknown owner unopenable', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_dependents: { 'A-1': { ids: ['B-9'] } }
        })
      ],
      [state()]
    );

    expect(
      lanes.queue[0].dependency_chips?.dependents?.[0].openable
    ).toBeUndefined();
  });

  test('gives a same-repo blocker outside every lane the card own repo', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['A-9'] }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.predecessors?.[0];
    expect(chip?.openable).toBe(true);
    expect(chip?.root_dir).toBe(WS_A);
  });

  test('leaves a foreign blocker of unknown owner unopenable', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['B-9'] }
        })
      ],
      [state()]
    );

    const chip = lanes.queue[0].dependency_chips?.predecessors?.[0];
    expect(chip?.openable).toBeUndefined();
    expect(chip?.root_dir).toBeUndefined();
  });

  test('falls back to the location map for a foreign blocker', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['B-9'] }
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-9' }]
        })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })]
    );

    expect(lanes.queue[0].dependency_chips?.predecessors?.[0].root_dir).toBe(
      WS_B
    );
  });

  test('draws no dependents chip without the queue decoration', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1' }] })],
      [state()]
    );

    expect(lanes.queue[0].dependency_chips).toBeUndefined();
  });

  test('draws no release chips when the row carries no material', () => {
    const lanes = buildLanes(
      [workspace({ runnable: [runnable('A-1')] })],
      [state()]
    );

    expect(lanes.runnable[0].dependency_chips).toBeUndefined();
  });

  test('carries the card own repo on a same-repo release chip', () => {
    const now = Date.now();
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              release_info: {
                released_by: [{ id: 'A-9', closed_at: now - 1000 }]
              }
            })
          ]
        })
      ],
      [state()]
    );

    const chip = lanes.runnable[0].dependency_chips?.released?.[0];
    expect(chip?.openable).toBe(true);
    expect(chip?.root_dir).toBe(WS_A);
  });

  test('keeps the released chips when a predecessor chip is added', () => {
    const now = Date.now();
    const lanes = buildLanes(
      [
        workspace({
          bead_blocked_by: { 'A-1': ['A-9'] },
          runnable: [
            runnable('A-1', {
              blocked: true,
              blocked_by: ['A-9'],
              release_info: {
                released_by: [{ id: 'A-7', closed_at: now - 10 }]
              }
            })
          ]
        })
      ],
      [state()]
    );

    const chips = lanes.runnable[0].dependency_chips;
    expect([chips?.released?.length, chips?.predecessors?.length]).toEqual([
      1, 1
    ]);
  });
});

describe('lane model bead overlay (UI-4tud §4.1)', () => {
  /**
   * @returns {Record<string, any>}
   */
  function overlayWorkspace() {
    return workspace({
      queue: [{ bead_id: 'A-2' }],
      serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-3' }] }],
      serial_lane_count: 1,
      pr_wait: [{ bead_id: 'A-4' }],
      done: [{ bead_id: 'A-6', added_at: 5 }],
      runnable: [runnable('A-5')],
      attempts: {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'running',
          started_at: 1
        }
      },
      bead_overlay: {
        'A-1': { priority: 0, from_id: 'A-100' },
        'A-2': {
          priority: 1,
          from_id: 'A-100',
          worker_created_from: 'SRC',
          worker_created_from_root_dir: '/repo/source'
        },
        'A-3': { priority: 2, from_id: 'A-100' },
        'A-4': {
          priority: 3,
          from_id: 'A-100',
          worker_created_from: 'SRC',
          worker_created_from_root_dir: '/repo/source'
        },
        'A-5': { priority: 4, from_id: 'A-100' },
        'A-6': {
          priority: 1,
          from_id: 'A-100',
          worker_created_from: 'SRC',
          worker_created_from_root_dir: '/repo/source'
        }
      }
    });
  }

  test('keeps the queue target through a missing middle overlay and refuses a conflicting path', () => {
    const origin = {
      kind: 'prerequisite',
      source_id: 'B-9',
      source_root_dir: WS_B
    };
    const middle = {
      priority: 1,
      worker_created_from: 'B-9',
      worker_created_from_root_dir: WS_B
    };
    const base = workspace({
      queue: ['A-1', 'A-2', 'A-3'].map((bead_id) => ({ bead_id })),
      bead_origins: { 'A-2': origin }
    });

    const rows = [
      undefined,
      middle,
      undefined,
      { ...middle, worker_created_from_root_dir: WS_A }
    ].map((entry) =>
      buildLanes(
        [
          {
            ...base,
            bead_overlay: {
              'A-1': { priority: 2 },
              'A-3': { priority: 2 },
              ...(entry ? { 'A-2': entry } : {})
            }
          }
        ],
        [state()]
      ).queue.find((row) => row.id === 'A-2')
    );

    expect(rows.map((row) => row?.bead_origin)).toEqual([
      origin,
      origin,
      origin,
      { kind: 'prerequisite', source_id: 'B-9' }
    ]);
    expect(rows.map((row) => row?.priority)).toEqual([
      undefined,
      1,
      undefined,
      1
    ]);
  });

  test('uses each workspace setting when the verdict replaces a creation fallback', () => {
    const source = { worker_created_from: 'B-9', from_id: 'B-8' };
    const base = workspace({
      queue: [{ bead_id: 'A-1' }],
      bead_overlay: { 'A-1': source }
    });
    const other = workspace({
      root_dir: WS_B,
      queue: [{ bead_id: 'B-1' }],
      bead_overlay: { 'B-1': source },
      show_bead_origin: false
    });
    const origin = {
      kind: 'prerequisite',
      source_id: 'B-8',
      source_root_dir: WS_B
    };

    const before = buildLanes([base, other], [state()]);
    const after = buildLanes(
      [
        { ...base, bead_origins: { 'A-1': origin } },
        { ...other, show_bead_origin: true }
      ],
      [state()]
    );

    expect(before.queue.find((row) => row.id === 'A-1')?.bead_origin).toEqual({
      kind: 'followup',
      source_id: 'B-9'
    });
    expect(
      before.queue.find((row) => row.id === 'B-1')?.bead_origin
    ).toBeNull();
    expect(after.queue.find((row) => row.id === 'A-1')?.bead_origin).toEqual(
      origin
    );
    expect(after.queue.find((row) => row.id === 'B-1')?.bead_origin).toEqual({
      kind: 'followup',
      source_id: 'B-9'
    });
  });

  test('overlays priority and origin on every lane row', () => {
    const lanes = buildLanes([overlayWorkspace()], [state()]);

    const rows = [
      ...lanes.runnable,
      ...lanes.queue,
      ...lanes.running,
      ...lanes.pr_wait,
      ...lanes.done
    ];
    expect(
      rows.map((row) => [row.id, row.priority, row.from_id]).sort()
    ).toEqual(
      [
        ['A-1', 0, 'A-100'],
        ['A-2', 1, 'A-100'],
        ['A-3', 2, 'A-100'],
        ['A-4', 3, 'A-100'],
        ['A-5', 4, 'A-100'],
        ['A-6', 1, 'A-100']
      ].sort()
    );
  });

  test('preserves creation provenance on noncandidate and done rows', () => {
    const lanes = buildLanes([overlayWorkspace()], [state()]);

    expect([lanes.queue[0], lanes.pr_wait[0], lanes.done[0]]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          worker_created_from: 'SRC',
          worker_created_from_root_dir: '/repo/source'
        })
      ])
    );
    for (const row of [lanes.queue[0], lanes.pr_wait[0], lanes.done[0]]) {
      expect(row.worker_created_from).toBe('SRC');
      expect(row.worker_created_from_root_dir).toBe('/repo/source');
    }
  });

  test('ships no carried_to on the done row', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-6', added_at: 5 }],
          bead_overlay: { 'A-6': { carried_to: ['A-7', 'A-8'] } }
        })
      ],
      [state()]
    );

    expect(lanes.done[0]).not.toHaveProperty('carried_to');
  });

  test('ships no rollup on the running tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          bead_overlay: {
            'A-1': {
              rollup: { total: 3, count: 1, current: null, children: [] }
            }
          },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'verify_failed',
              finished_at: 9
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0]).not.toHaveProperty('rollup');
  });

  test('leaves a bead without an overlay key unchanged', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-9': { priority: 0, from_id: 'A-100' } }
        })
      ],
      [state()]
    );

    expect([lanes.queue[0].priority, lanes.queue[0].from_id]).toEqual([
      undefined,
      undefined
    ]);
  });

  test('derives the 복잡 chip from the overlay labels and metadata', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: {
            'A-2': {
              labels: ['complex'],
              metadata: { complex_reason: 'hard_diagnosis' }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].complex_reason).toBe('hard_diagnosis');
  });

  test('derives the 복잡 chip and the area labels from the snapshot bead_labels', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_labels: { 'A-2': ['complex', 'frontend'] },
          bead_overlay: {
            'A-2': { metadata: { complex_reason: 'hard_diagnosis' } }
          }
        })
      ],
      [state()]
    );

    expect([lanes.queue[0].complex_reason, lanes.queue[0].labels]).toEqual([
      'hard_diagnosis',
      ['complex', 'frontend']
    ]);
  });

  test('keeps the overlay labels ahead of the snapshot bead_labels', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_labels: { 'A-2': ['backend'] },
          bead_overlay: { 'A-2': { labels: ['frontend'], metadata: {} } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].labels).toEqual(['frontend']);
  });

  test('keeps labels unknown for a bead absent from bead_labels', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_labels: { 'A-9': ['complex'] }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].labels).toBeUndefined();
  });

  test('leaves the 복잡 chip off an overlay carrying the reason without the label', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: {
            'A-2': { metadata: { complex_reason: 'hard_diagnosis' } }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].complex_reason).toBeUndefined();
  });

  test('leaves the 복잡 chip off an overlay carrying the label without a reason', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { labels: ['complex'], metadata: {} } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].complex_reason).toBeUndefined();
  });

  test('derives the waiting row exec chips from the overlay metadata', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { metadata: {} } }
        })
      ],
      [
        state({
          execution_defaults: EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.queue[0].exec_chips?.orchestration?.text).toBe(
      'claude-sonnet'
    );
  });

  test('prefers the quick_fix orchestration value on a quick_fix bead', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { metadata: { route: 'quick_fix' } } }
        })
      ],
      [
        state({
          execution_defaults: EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {},
          orchestration_model: 'sonnet',
          quick_fix_orchestration_model: 'opus'
        })
      ]
    );

    expect(lanes.queue[0].exec_chips?.orchestration?.text).toBe(
      'opus (quick_fix)'
    );
  });

  test('leaves a general bead on the general orchestration value', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { metadata: { route: 'spec_backed' } } }
        })
      ],
      [
        state({
          execution_defaults: EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {},
          orchestration_model: 'sonnet',
          quick_fix_orchestration_model: 'opus'
        })
      ]
    );

    expect(lanes.queue[0].exec_chips?.orchestration?.text).toBe('sonnet');
  });

  test('resolves the running tile worker chip against the attempt runner', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1,
              runner: 'codex',
              model: 'sonnet'
            }
          },
          bead_overlay: { 'A-1': { metadata: {} } }
        })
      ],
      [
        state({
          execution_defaults: ROUTED_EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.running[0].exec_chips?.worker?.text).toBe(
      'inherit→codex · auto · auto'
    );
  });

  test('resolves the running tile worker chip against the pinned route', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1,
              runner: 'codex'
            }
          },
          bead_overlay: { 'A-1': { metadata: {}, route: 'quick_fix' } }
        })
      ],
      [
        state({
          execution_defaults: ROUTED_EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.running[0].exec_chips?.worker?.text).toBe('메인');
  });

  test('leaves the running tile worker chip null without overlay metadata', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1,
              runner: 'codex'
            }
          },
          bead_overlay: { 'A-1': { priority: 1 } }
        })
      ],
      [
        state({
          execution_defaults: ROUTED_EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.running[0].exec_chips?.worker).toBeNull();
  });

  test('resolves the exec chips against the route the overlay names', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { metadata: {}, route: 'quick_fix' } }
        })
      ],
      [
        state({
          execution_defaults: ROUTED_EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.queue[0].exec_chips?.worker?.text).toBe('메인');
  });

  test('falls back to no route when the overlay names none', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { metadata: {} } }
        })
      ],
      [
        state({
          execution_defaults: ROUTED_EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.queue[0].exec_chips?.worker?.text).not.toBe('메인');
  });

  test('reads the repo execution defaults from the workspaces_state row', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { metadata: {} } }
        })
      ],
      [state({ runner_catalog: { runtimes: {} }, session_defaults: {} })]
    );

    expect(lanes.queue[0].exec_chips).toBeUndefined();
  });
});

describe('lane model as_given candidate order (UI-4tud §4.3)', () => {
  test('keeps the input order and draws no repo sections', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-3', { updated_at: 1 }),
            runnable('A-1', { updated_at: 300 }),
            runnable('A-2', { updated_at: 200 })
          ]
        })
      ],
      [state()],
      { candidate_sort: 'as_given' }
    );

    expect([
      lanes.runnable.map((row) => row.id),
      lanes.runnable_sections,
      lanes.runnable_flat
    ]).toEqual([['A-3', 'A-1', 'A-2'], [], true]);
  });

  test('still applies the display filter to the given order', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-3', { blocked: true }),
            runnable('A-1'),
            runnable('A-2')
          ]
        })
      ],
      [state()],
      {
        candidate_sort: 'as_given',
        candidate_filter: { show_blocked: false, readiness: 'all', routes: [] }
      }
    );

    expect(lanes.runnable.map((row) => row.id)).toEqual(['A-1', 'A-2']);
  });
});

describe('quick_fix 착지 재개 자격 (UI-8h1x §3.3b)', () => {
  test.each([undefined, 'route_changed:quick_fix→spec_backed'])(
    'preserves resume eligibility with diagnostic %s',
    (resume_refused) => {
      const attempts = {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'failed',
          session_id: 'sid',
          cause: 'no_pr',
          resume_refused
        }
      };

      const tile = activeByBead(attempts, new Map()).get('A-1');

      expect(tile?.can_resume).toBe(true);
      expect(tile?.failure?.resume_eligible).toBe(true);
      if (resume_refused) {
        expect(tile?.failure?.resume_refused_sentence).toBe(
          '승인된 작업 방식이 quick_fix에서 spec_backed로 바뀌어 이전 세션을 이어갈 수 없습니다. [폐기] 뒤 후보에서 대기열에 다시 배치하면 현재 방식으로 새로 시작됩니다.'
        );
      } else {
        expect(tile?.failure).not.toHaveProperty('resume_refused_sentence');
      }
    }
  );

  /**
   * One failed quick_fix landing attempt that never recorded a session id.
   *
   * @param {string} reason
   */
  function sessionlessLandingFailure(reason) {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'failed',
        finished_at: 123,
        cause: `quickfix_landing_failed:${reason}`,
        quickfix_lane: true,
        quickfix_landing: {
          cursor: 'base_containment',
          head_sha: 'a'.repeat(40),
          reason
        }
      }
    };
  }

  test('resumes a settlement-natured failure that carries no session id', () => {
    const map = activeByBead(
      sessionlessLandingFailure('containment_unobservable'),
      new Map()
    );

    expect(map.get('A-1')?.failure?.resume_eligible).toBe(true);
    expect(map.get('A-1')?.failure?.resume_reason).toBeNull();
  });

  test('refuses a session-natured failure that carries no session id', () => {
    const map = activeByBead(
      sessionlessLandingFailure('push_not_contained'),
      new Map()
    );

    expect(map.get('A-1')?.failure?.resume_eligible).toBe(false);
    expect(map.get('A-1')?.failure?.resume_reason).toBe(
      'session_id 없는 구 attempt — 작업 재개 불가'
    );
  });

  test('keeps refusing an already-resumed settlement failure', () => {
    const attempts = sessionlessLandingFailure('containment_unobservable');

    const map = activeByBead(
      {
        ...attempts,
        t2: {
          attempt_id: 't2',
          bead_id: 'A-1',
          status: 'failed',
          finished_at: 456,
          resumed_from: 't1'
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.failure?.attempt_id).toBe('t2');
    expect(map.get('A-1')?.failure?.resume_eligible).toBe(false);
  });

  test('leaves an ordinary failure without a landing record on the session rule', () => {
    const map = activeByBead(
      {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'failed',
          finished_at: 123,
          cause: 'session_failed:is_error'
        }
      },
      new Map()
    );

    expect(map.get('A-1')?.failure?.resume_eligible).toBe(false);
    expect(map.get('A-1')?.failure?.resume_reason).toBe(
      'session_id 없는 구 attempt — 작업 재개 불가'
    );
  });
});

/**
 * One workspace carrying exactly one item of every lane kind: 후보 · 병렬 · 직렬
 * · 실행중 · 세션 · PR 대기 · 완료.
 *
 * @returns {Record<string, any>}
 */
function everyLaneWorkspace() {
  return workspace({
    runnable: [runnable('CAND-1')],
    queue: [{ bead_id: 'PAR-1' }],
    serial_lanes: [{ id: 's1', entries: [{ bead_id: 'SER-1' }] }],
    session_active: [{ bead_id: 'SES-1', title: 'title SES-1' }],
    pr_wait: [{ bead_id: 'PR-1' }],
    done: [{ bead_id: 'DONE-1', added_at: 1 }],
    attempts: {
      t1: {
        attempt_id: 't1',
        bead_id: 'RUN-1',
        status: 'running',
        started_at: 10
      }
    },
    bead_titles: {
      'PAR-1': 'title PAR-1',
      'SER-1': 'title SER-1',
      'RUN-1': 'title RUN-1',
      'PR-1': 'title PR-1',
      'DONE-1': 'title DONE-1'
    }
  });
}

describe('레인 항목에는 검색 판정이 없다 (UI-f2sy §6.3)', () => {
  test('tags no lane kind with a search verdict', () => {
    const lanes = buildLanes([everyLaneWorkspace()], [state()]);

    const untagged = [
      lanes.runnable[0],
      lanes.queue_groups[0].sublanes.parallel[0],
      lanes.queue_groups[0].sublanes.serial[0].items[0],
      ...lanes.running,
      lanes.pr_wait[0],
      lanes.done[0]
    ].every((/** @type {any} */ item) => !Object.hasOwn(item, 'search_match'));

    expect(untagged).toBe(true);
  });
});

describe('candidate route filter (UI-q1tg §3.2)', () => {
  const repo = () =>
    workspace({
      runnable: [
        runnable('A-1', { workflow: { route: 'quick_fix' } }),
        runnable('A-2', { workflow: { route: 'spec_backed' } }),
        runnable('A-3', { workflow: { route: 'full_plan' } }),
        runnable('A-4', {
          workflow: { route: 'quick_fix', route_source: 'derived' }
        }),
        runnable('A-5')
      ]
    });

  /**
   * @param {string[]} routes
   */
  const filtered = (routes) =>
    buildLanes([repo()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, routes }
    });

  test('shows every candidate when no route is selected', () => {
    const lanes = filtered([]);

    expect(lanes.runnable.map((r) => r.id).sort()).toEqual([
      'A-1',
      'A-2',
      'A-3',
      'A-4',
      'A-5'
    ]);
  });

  test('hides candidates outside the one selected route', () => {
    const lanes = filtered(['quick_fix']);

    expect(lanes.runnable.map((r) => r.id)).toEqual(['A-1']);
  });

  test('keeps candidates from every selected route', () => {
    const lanes = filtered(['quick_fix', 'full_plan']);

    expect(lanes.runnable.map((r) => r.id).sort()).toEqual(['A-1', 'A-3']);
  });

  test('catches a derived route with the unset value', () => {
    const lanes = filtered(['unset']);

    expect(lanes.runnable.map((r) => r.id).sort()).toEqual(['A-4', 'A-5']);
  });

  test('counts the rows the route filter alone hid', () => {
    const lanes = filtered(['spec_backed']);

    expect(lanes.runnable_hidden.route).toBe(4);
  });

  test('counts a route-hidden row per control under per_control', () => {
    const lanes = filtered(['spec_backed']);

    expect(lanes.runnable_hidden).toMatchObject({
      blocked: 0,
      readiness: 0,
      route: 4
    });
  });

  test('ignores an unknown stored route value', () => {
    const lanes = filtered(['not_a_route']);

    expect(lanes.runnable.map((r) => r.id).sort()).toEqual([
      'A-1',
      'A-2',
      'A-3',
      'A-4',
      'A-5'
    ]);
  });
});

describe('완료 행 실행 사실 (UI-q1tg §3.4)', () => {
  const IMPL_ATTEMPT = {
    t1: {
      attempt_id: 't1',
      bead_id: 'A-1',
      status: 'done',
      finished_at: 20,
      runner: 'codex',
      model: 'sonnet'
    }
  };

  test('derives the done row exec chips from the last implementation attempt', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          attempts: IMPL_ATTEMPT
        })
      ],
      [state()]
    );

    expect(lanes.done[0].exec_chips?.orchestration?.text).toBe(
      'codex · sonnet'
    );
  });

  test('keeps the done row exec chips when the pin changes after the run', () => {
    const done_row = (/** @type {Record<string, any>} */ overlay) =>
      buildLanes(
        [
          workspace({
            done: [{ bead_id: 'A-1', added_at: 30 }],
            attempts: IMPL_ATTEMPT,
            bead_overlay: overlay
          })
        ],
        [
          state({
            execution_defaults: EXECUTION_DEFAULTS,
            runner_catalog: { runtimes: {} },
            session_defaults: {}
          })
        ]
      ).done[0];

    const before = done_row({});
    const after = done_row({
      'A-1': { metadata: { orchestration_model: 'opus' } }
    });

    expect(after.exec_chips?.orchestration?.text).toBe(
      before.exec_chips?.orchestration?.text
    );
  });

  test('draws no done row exec chips when the attempt record is gone', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          bead_overlay: { 'A-1': { metadata: { orchestration_model: 'opus' } } }
        })
      ],
      [
        state({
          execution_defaults: EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.done[0].exec_chips).toBeUndefined();
  });

  test('derives the done worker chip from the attempt impl_actor', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          attempts: {
            t1: {
              ...IMPL_ATTEMPT.t1,
              impl_actor: {
                kind: 'delegated',
                model: 'gpt-5-codex',
                effort: 'high',
                label: 'gpt-5-codex/high'
              }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].exec_chips?.worker?.text).toBe('gpt-5-codex · high');
  });

  test('keeps the done worker chip when the current pin names another model', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          attempts: {
            t1: {
              ...IMPL_ATTEMPT.t1,
              impl_actor: {
                kind: 'delegated',
                model: 'gpt-5-codex',
                effort: 'high',
                label: 'gpt-5-codex/high'
              }
            }
          },
          bead_overlay: {
            'A-1': { metadata: { impl_model: 'opus', impl_effort: 'low' } }
          }
        })
      ],
      [
        state({
          execution_defaults: EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.done[0].exec_chips?.worker?.text).toBe('gpt-5-codex · high');
  });

  test('shows the direct implementation as the main worker chip', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          attempts: {
            t1: {
              ...IMPL_ATTEMPT.t1,
              impl_actor: {
                kind: 'main',
                model: null,
                effort: null,
                label: 'main'
              }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].exec_chips?.worker?.text).toBe('메인');
  });

  test('omits the done worker chip when the attempt carries no impl_actor', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          attempts: IMPL_ATTEMPT,
          bead_overlay: {
            'A-1': { metadata: { impl_model: 'opus', impl_effort: 'low' } }
          }
        })
      ],
      [
        state({
          execution_defaults: EXECUTION_DEFAULTS,
          runner_catalog: { runtimes: {} },
          session_defaults: {}
        })
      ]
    );

    expect(lanes.done[0].exec_chips?.worker).toBeNull();
  });

  test('carries the done row route from the workflow projection', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          bead_workflow: { 'A-1': { route: 'spec_backed' } }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].workflow?.route).toBe('spec_backed');
  });

  test('carries the done row route from the monitor overlay', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 30 }],
          bead_overlay: { 'A-1': { route: 'full_plan' } }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].workflow?.route).toBe('full_plan');
  });
});

describe('대기 진입 유예 재료 (UI-q1tg §3.3·§3.5)', () => {
  test('carries the queue entry added_at onto a waiting row', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1', added_at: 1000 }] })],
      [state()]
    );

    expect(lanes.queue[0].added_at).toBe(1000);
  });

  test('draws no admission badge for a grace refusal', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1', added_at: 1000 }],
          admission: { 'A-1': { reason: 'grace_period' } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].reason).toBe('');
  });

  test('fills a waiting row route from the monitor overlay', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1', added_at: 1000 }],
          bead_overlay: { 'A-1': { route: 'quick_fix' } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].workflow?.route).toBe('quick_fix');
  });

  test('classifies route the one way the chip and the filter share', () => {
    const values = [
      routeChipValue(null),
      routeChipValue({ chips: {} }),
      routeChipValue({
        chips: { route: 'quick_fix', route_source: 'derived' }
      }),
      routeChipValue({
        chips: { route: 'quick_fix', route_source: 'explicit' }
      })
    ];

    expect(values).toEqual([null, 'unset', 'unset', 'quick_fix']);
  });
});

// 게이트 투영 (UI-01wh §3.1). 막힌 대기 행이 정지·보류를 말하는 유일한 자리이므로
// "어느 행이 막힌 행인가"의 판정이 이 블록의 주제다.
describe('waiting row gate projection (UI-01wh §3.1)', () => {
  const GATE_CATALOG = {
    runners: {
      claude: {
        command: 'claude',
        models: { sonnet: { id: 'claude-sonnet' } }
      },
      codex: { command: 'codex', models: { sol: { id: 'gpt-sol' } } }
    }
  };

  /**
   * @param {Partial<Record<string, any>>} [patch]
   */
  function gateState(patch = {}) {
    return state({
      execution_defaults: EXECUTION_DEFAULTS,
      runner_catalog: GATE_CATALOG,
      session_defaults: {},
      ...patch
    });
  }

  /**
   * @param {string[]} ids
   */
  function overlays(ids) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const id of ids) {
      out[id] = { metadata: {} };
    }
    return out;
  }

  const SYSTEMIC = {
    kind: 'systemic',
    cause: 'loud_fail_blocker',
    since: 5000,
    bead_ids: ['A-1'],
    halted_by_attempt_id: 't9'
  };

  test('ignores a retired queue hold on every parallel and serial row', () => {
    const lanes = buildLanes(
      [
        workspace({
          hold: SYSTEMIC,
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-3' }, { bead_id: 'A-4' }] }
          ]
        })
      ],
      [gateState()]
    );

    const by_id = new Map(lanes.queue.map((row) => [row.id, row.gate]));
    expect([
      by_id.get('A-1')?.kind,
      by_id.get('A-1')?.since,
      by_id.get('A-2')?.kind,
      by_id.get('A-3')?.kind,
      by_id.get('A-4')
    ]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  test('draws no gate anywhere when a hold stands with no waiting row', () => {
    const lanes = buildLanes(
      [workspace({ hold: SYSTEMIC, runnable: [runnable('A-9')] })],
      [gateState()]
    );

    expect([
      lanes.queue.length,
      lanes.runnable.some((row) => row.gate !== undefined)
    ]).toEqual([0, false]);
  });

  test('gates only the rows whose resolved runner carries the outage target', () => {
    const outage_hold = {
      claude: {
        since: 1,
        generation: 1,
        targets: [
          {
            kind: 'outage',
            model: 'sonnet',
            account: null,
            next_probe_at: 9000
          }
        ]
      }
    };
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          provider_hold: outage_hold,
          bead_overlay: {
            'A-1': { metadata: {} },
            'A-2': { metadata: { orchestration_model: 'sol' } }
          }
        })
      ],
      [gateState()]
    );

    expect([
      lanes.queue[0].gate?.kind,
      lanes.queue[0].gate?.next_at,
      lanes.queue[1].gate
    ]).toEqual(['provider_outage', 9000, undefined]);
  });

  // RED 16 (spec §5)
  test('carries the provider hold since and its resolved runner on the gate', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          provider_hold: {
            claude: {
              since: 4242,
              generation: 1,
              targets: [
                {
                  kind: 'outage',
                  model: 'sonnet',
                  account: null,
                  next_probe_at: 9000
                }
              ]
            }
          },
          bead_overlay: { 'A-1': { metadata: {} } }
        })
      ],
      [gateState()]
    );

    expect([lanes.queue[0].gate?.since, lanes.queue[0].gate?.runner]).toEqual([
      4242,
      'claude'
    ]);
  });

  // RED 17 (spec §5)
  test('marks a runner with a probeable target as probe ready', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          provider_hold: {
            claude: {
              since: 4242,
              generation: 1,
              targets: [
                {
                  kind: 'outage',
                  model: 'sonnet',
                  account: null,
                  next_probe_at: 9000
                }
              ]
            }
          },
          bead_overlay: { 'A-1': { metadata: {} } }
        })
      ],
      [gateState()]
    );

    expect(lanes.queue[0].gate?.probe_ready).toBe(true);
  });

  test('draws no provider gate without a runner catalog to resolve', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: overlays(['A-1']),
          provider_hold: {
            claude: {
              since: 1,
              generation: 1,
              targets: [{ kind: 'outage', model: 'sonnet', account: null }]
            }
          }
        })
      ],
      [gateState({ runner_catalog: null })]
    );

    expect(lanes.queue[0].gate).toBeUndefined();
  });

  test('gates the whole runner on a usage_limit target with no account', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: overlays(['A-1']),
          provider_hold: {
            claude: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'usage_limit',
                  model: 'sonnet',
                  account: null,
                  resets_at: 7000
                }
              ]
            }
          }
        })
      ],
      [gateState()]
    );

    expect([lanes.queue[0].gate?.kind, lanes.queue[0].gate?.next_at]).toEqual([
      'provider_usage',
      7000
    ]);
  });

  test('gates a usage_limit account only on the row that resolves to it', () => {
    const limit_hold = {
      claude: {
        since: 1,
        generation: 1,
        targets: [
          {
            kind: 'usage_limit',
            model: 'sonnet',
            account: 'a@example.com',
            resets_at: 7000
          }
        ]
      }
    };
    const account_catalog = {
      claude: [
        { email: 'a@example.com', alias: '업무', active: false },
        { email: 'b@example.com', alias: '개인', active: true }
      ]
    };
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          provider_hold: limit_hold,
          account_catalog,
          bead_overlay: {
            'A-1': { metadata: { claude_account: 'a@example.com' } },
            'A-2': { metadata: { claude_account: 'b@example.com' } }
          }
        })
      ],
      [gateState()]
    );

    expect([lanes.queue[0].gate?.kind, lanes.queue[1].gate]).toEqual([
      'provider_usage',
      undefined
    ]);
  });

  // UI-3v1h §5.1: 계정을 가진 credential outage는 그 계정만 막는다 — 서버
  // 게이트(`scheduler.js providerDispatchHeld`)와 같은 범위다.
  test('gates a credential outage only on the row that resolves to its account', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          provider_hold: {
            claude: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'outage',
                  detail: 'credential',
                  model: 'sonnet',
                  account: 'a@example.com',
                  next_probe_at: 9000
                }
              ]
            }
          },
          bead_overlay: {
            'A-1': { metadata: { claude_account: 'a@example.com' } },
            'A-2': { metadata: { claude_account: 'b@example.com' } }
          }
        })
      ],
      [gateState()]
    );

    expect([lanes.queue[0].gate?.kind, lanes.queue[1].gate]).toEqual([
      'provider_outage',
      undefined
    ]);
  });

  // UI-3v1h §5.5: 이 저장소에 멤버가 없는 전역 target도 같은 칩을 세운다.
  test('gates a row on a global target no attempt here waits on', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          provider_hold: {
            claude: {
              since: 1,
              generation: 4,
              targets: [
                {
                  target_id: 't-1',
                  origin: '/elsewhere',
                  kind: 'usage_limit',
                  detail: 'usage_limit',
                  model: 'sonnet',
                  account: 'a@example.com',
                  resets_at: 7000,
                  attempt_ids: []
                }
              ]
            }
          },
          bead_overlay: {
            'A-1': { metadata: { claude_account: 'a@example.com' } }
          }
        })
      ],
      [gateState()]
    );

    expect([lanes.queue[0].gate?.kind, lanes.queue[0].gate?.runner]).toEqual([
      'provider_usage',
      'claude'
    ]);
  });

  test('resolves the row account from the workspace default before the active login', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: overlays(['A-1']),
          workspace_account_defaults: { claude_account: 'repo@example.com' },
          account_catalog: {
            claude: [
              { email: 'repo@example.com', alias: '저장소', active: false },
              { email: 'active@example.com', alias: '로그인', active: true }
            ]
          },
          provider_hold: {
            claude: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'usage_limit',
                  model: 'sonnet',
                  account: 'repo@example.com',
                  resets_at: 7000
                }
              ]
            }
          }
        })
      ],
      [gateState()]
    );

    expect([lanes.queue[0].gate?.kind, lanes.queue[0].gate?.next_at]).toEqual([
      'provider_usage',
      7000
    ]);
  });

  test.each(['claude', 'codex'])(
    'omits predicted account usage holds when %s can switch accounts',
    (runner) => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-2' }] }],
            bead_overlay: Object.fromEntries(
              ['A-1', 'A-2'].map((id) => [
                id,
                {
                  metadata: {
                    orchestration_model: runner === 'codex' ? 'sol' : 'sonnet'
                  }
                }
              ])
            ),
            account_catalog: {
              [runner]: [
                { email: 'a@example.com', key: 'a@example.com', active: true }
              ]
            },
            provider_limit_policy: {
              [runner]: { mode: 'switch', accounts: ['b@example.com'] }
            },
            provider_hold: {
              [runner]: {
                targets: [{ kind: 'usage_limit', account: 'a@example.com' }]
              }
            }
          })
        ],
        [gateState()]
      );

      expect(lanes.queue.map((row) => row.gate)).toEqual([
        undefined,
        undefined
      ]);
    }
  );

  test.each([
    ['missing policy', undefined],
    ['hold mode', { claude: { mode: 'hold', accounts: ['b@example.com'] } }],
    ['empty switch accounts', { claude: { mode: 'switch', accounts: [] } }],
    [
      'another runner policy',
      { codex: { mode: 'switch', accounts: ['b@example.com'] } }
    ]
  ])('keeps the predicted usage gate with %s', (_name, policy) => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: {
            'A-1': { metadata: { claude_account: 'a@example.com' } }
          },
          provider_limit_policy: policy,
          provider_hold: {
            claude: {
              targets: [{ kind: 'usage_limit', account: 'a@example.com' }]
            }
          }
        })
      ],
      [gateState()]
    );

    expect(lanes.queue[0].gate?.kind).toBe('provider_usage');
  });

  test.each([
    [{ kind: 'usage_limit', account: null }, 'provider_usage'],
    [{ kind: 'outage', account: null }, 'provider_outage'],
    [
      { kind: 'outage', detail: 'credential', account: 'a@example.com' },
      'provider_outage'
    ]
  ])('keeps non-switchable target %j visible', (target, kind) => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: {
            'A-1': { metadata: { claude_account: 'a@example.com' } }
          },
          provider_limit_policy: {
            claude: { mode: 'switch', accounts: ['b@example.com'] }
          },
          provider_hold: { claude: { targets: [target] } }
        })
      ],
      [gateState()]
    );

    expect(lanes.queue[0].gate?.kind).toBe(kind);
  });

  test('keeps the server admission gate when account switching found no candidate', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: {
            'A-1': { metadata: { claude_account: 'a@example.com' } }
          },
          provider_limit_policy: {
            claude: { mode: 'switch', accounts: ['b@example.com'] }
          },
          provider_hold: {
            claude: {
              targets: [{ kind: 'usage_limit', account: 'a@example.com' }]
            }
          },
          admission: {
            'A-1': {
              reason: 'provider_gate',
              gate: {
                runner: 'claude',
                kind: 'usage_limit',
                account: 'a@example.com'
              }
            }
          }
        })
      ],
      [gateState()]
    );

    expect(lanes.queue[0].gate?.kind).toBe('provider_usage');
  });

  // 계정은 칩을 떠나 팝업에만 남는다 (UI-pw2g §3.3): 칩은 리셋 시각까지고 어느
  // 계정의 보류인지는 그 칩이 여는 팝업이 계속 말한다.
  test('keeps the account out of the usage gate label but inside its popup lines', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: {
            'A-1': { metadata: { claude_account: 'a@example.com' } }
          },
          account_catalog: {
            claude: [{ email: 'a@example.com', alias: '업무', active: true }]
          },
          provider_hold: {
            claude: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'usage_limit',
                  model: 'sonnet',
                  account: 'a@example.com',
                  resets_at: 7000
                }
              ]
            }
          }
        })
      ],
      [gateState()]
    );

    expect(lanes.queue[0].gate?.label).not.toContain('업무');
    expect(lanes.queue[0].gate?.lines).toContain(
      'sonnet · a@example.com (업무)'
    );
  });

  test('draws no usage gate when the row account cannot be resolved', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: overlays(['A-1']),
          provider_hold: {
            claude: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'usage_limit',
                  model: 'sonnet',
                  account: 'a@example.com',
                  resets_at: 7000
                }
              ]
            }
          }
        })
      ],
      [gateState()]
    );

    expect(lanes.queue[0].gate).toBeUndefined();
  });

  test('keeps the queue gate on the chip and appends the provider reason', () => {
    const lanes = buildLanes(
      [
        workspace({
          hold: SYSTEMIC,
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: overlays(['A-1']),
          provider_hold: {
            claude: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'outage',
                  model: 'sonnet',
                  account: null,
                  next_probe_at: 9000
                }
              ]
            }
          }
        })
      ],
      [gateState()]
    );

    const gate = lanes.queue[0].gate;
    expect(gate?.kind).toBe('provider_outage');
  });

  test('skips the provider judgment until the row metadata was observed', () => {
    const outage_hold = {
      claude: {
        since: 1,
        generation: 1,
        targets: [
          {
            kind: 'outage',
            model: 'sonnet',
            account: null,
            next_probe_at: 9000
          }
        ]
      }
    };

    const lanes = buildLanes(
      [
        workspace({
          hold: SYSTEMIC,
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          provider_hold: outage_hold,
          // A-1: 오버레이 없음, A-2: 오버레이는 있으나 metadata 키 없음
          bead_overlay: { 'A-2': { route: 'spec_backed' } }
        })
      ],
      [gateState()]
    );

    expect(
      lanes.queue.map((item) => [
        item.gate?.kind,
        item.gate?.lines.some((line) => line.startsWith('공급자:')) === true
      ])
    ).toEqual([
      [undefined, false],
      [undefined, false]
    ]);
  });

  test('opens the provider popup with the chip sentence and the hold start', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: overlays(['A-1']),
          provider_hold: {
            claude: {
              since: 1_800_000_000_000,
              generation: 1,
              targets: [
                {
                  kind: 'outage',
                  model: 'sonnet',
                  account: null,
                  next_probe_at: 9000
                }
              ]
            }
          }
        })
      ],
      [gateState()]
    );

    const gate = lanes.queue[0].gate;
    expect([
      gate?.lines[0] === gate?.title,
      gate?.lines[0] === gate?.label,
      gate?.lines[1]?.startsWith('시작 ')
    ]).toEqual([true, true, true]);
  });

  test('resolves a codex row account by the active durable key', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          account_catalog: {
            codex: [
              { key: 'acct-1', email: 'one@example.com', active: true },
              { key: 'acct-2', email: 'two@example.com', active: false }
            ]
          },
          provider_hold: {
            codex: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'usage_limit',
                  model: 'sol',
                  account: 'acct-1',
                  resets_at: 7000
                }
              ]
            }
          },
          bead_overlay: {
            'A-1': { metadata: { orchestration_model: 'sol' } },
            'A-2': {
              metadata: { orchestration_model: 'sol', codex_account: 'acct-2' }
            }
          }
        })
      ],
      [gateState()]
    );

    expect([lanes.queue[0].gate?.kind, lanes.queue[1].gate]).toEqual([
      'provider_usage',
      undefined
    ]);
  });

  test('names a codex gate account by its email in the popup lines', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          account_catalog: {
            codex: [{ key: 'acct-1', email: 'one@example.com', active: true }]
          },
          provider_hold: {
            codex: {
              since: 1,
              generation: 1,
              targets: [
                {
                  kind: 'usage_limit',
                  model: 'sol',
                  account: 'acct-1',
                  resets_at: 7000
                }
              ]
            }
          },
          bead_overlay: {
            'A-1': { metadata: { orchestration_model: 'sol' } }
          }
        })
      ],
      [gateState()]
    );

    expect(lanes.queue[0].gate?.lines).toContain('sol · one@example.com');
  });

  // 서버 판정이 기록으로 오면 그것이 칩의 재료이고 자체 판정은 예측으로 내려간다
  // (UI-1l3a §3.3). 두 층이 어긋나는 행이 이 블록의 주제다.
  describe('서버 기록으로 선 공급자 게이트 (UI-1l3a §3.3)', () => {
    const LIMIT_HOLD = {
      claude: {
        since: 4242,
        generation: 1,
        targets: [
          {
            kind: 'usage_limit',
            model: 'sonnet',
            account: 'a@example.com',
            resets_at: 7000
          }
        ]
      }
    };

    /**
     * @param {Partial<Record<string, any>>} [patch]
     * @returns {Record<string, any>}
     */
    function admission(patch = {}) {
      return {
        'A-1': {
          reason: 'provider_gate',
          at: 5000,
          gate: {
            runner: 'claude',
            kind: 'usage_limit',
            account: null,
            unresolved: true,
            ...patch
          }
        }
      };
    }

    test('draws the recorded gate as a chip without a slot 1 badge', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: overlays(['A-1']),
            provider_hold: LIMIT_HOLD,
            admission: admission()
          })
        ],
        [gateState()]
      );

      expect([lanes.queue[0].reason, lanes.queue[0].gate?.kind]).toEqual([
        '',
        'provider_usage'
      ]);
    });

    test('keeps the recorded gate where the row resolves no account of its own', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: overlays(['A-1']),
            provider_hold: LIMIT_HOLD,
            admission: admission()
          })
        ],
        [gateState()]
      );

      const gate = lanes.queue[0].gate;
      expect([
        gate?.probe_ready,
        gate?.lines.some((line) => line.startsWith('계정: 미해석'))
      ]).toEqual([true, true]);
    });

    test('draws the recorded outage gate on a target that kept its account', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: overlays(['A-1']),
            provider_hold: {
              claude: {
                since: 1,
                generation: 1,
                targets: [
                  {
                    kind: 'outage',
                    model: 'sonnet',
                    account: 'a@example.com',
                    next_probe_at: 9000
                  }
                ]
              }
            },
            admission: admission({
              kind: 'outage',
              account: 'a@example.com',
              unresolved: false
            })
          })
        ],
        [gateState()]
      );

      expect([
        lanes.queue[0].gate?.kind,
        lanes.queue[0].gate?.lines.some((line) =>
          line.startsWith('계정: 미해석')
        )
      ]).toEqual(['provider_outage', false]);
    });

    // UI-3v1h §5.1: 계정 단위 credential 기록은 그 계정으로 해석되는 행에서만 선다.
    test('drops a recorded credential gate once the row resolves another account', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: {
              'A-1': { metadata: { claude_account: 'b@example.com' } }
            },
            provider_hold: {
              claude: {
                since: 1,
                generation: 1,
                targets: [
                  {
                    kind: 'outage',
                    detail: 'credential',
                    model: 'sonnet',
                    account: 'a@example.com',
                    next_probe_at: 9000
                  }
                ]
              }
            },
            admission: admission({
              kind: 'outage',
              account: 'a@example.com',
              unresolved: false
            })
          })
        ],
        [gateState()]
      );

      expect(lanes.queue[0].gate).toBeUndefined();
    });

    test('drops the recorded gate once that runner hold is gone', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: overlays(['A-1']),
            provider_hold: {},
            admission: admission()
          })
        ],
        [gateState()]
      );

      expect(lanes.queue[0].gate).toBeUndefined();
    });

    test('keeps an unresolved record the front-end catalog alone contradicts', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: overlays(['A-1']),
            account_catalog: {
              claude: [
                { email: 'a@example.com', alias: '업무', active: false },
                { email: 'b@example.com', alias: '개인', active: true }
              ]
            },
            provider_hold: LIMIT_HOLD,
            admission: admission()
          })
        ],
        [gateState()]
      );

      expect(lanes.queue[0].gate?.kind).toBe('provider_usage');
    });

    test('ignores an unresolved record once the repo declares a default account', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: overlays(['A-1']),
            workspace_account_defaults: { claude_account: 'b@example.com' },
            account_catalog: {
              claude: [
                { email: 'a@example.com', alias: '업무', active: false },
                { email: 'b@example.com', alias: '개인', active: false }
              ]
            },
            provider_hold: LIMIT_HOLD,
            admission: admission()
          })
        ],
        [gateState()]
      );

      expect(lanes.queue[0].gate).toBeUndefined();
    });

    test('ignores a recorded gate whose account the row no longer resolves', () => {
      const lanes = buildLanes(
        [
          workspace({
            queue: [{ bead_id: 'A-1' }],
            bead_overlay: overlays(['A-1']),
            workspace_account_defaults: { claude_account: 'b@example.com' },
            account_catalog: {
              claude: [
                { email: 'a@example.com', alias: '업무', active: false },
                { email: 'b@example.com', alias: '개인', active: false }
              ]
            },
            provider_hold: LIMIT_HOLD,
            admission: admission({
              account: 'a@example.com',
              unresolved: false
            })
          })
        ],
        [gateState()]
      );

      expect(lanes.queue[0].gate).toBeUndefined();
    });
  });
});

describe('보류 선반과 세 필터 축 (UI-p7s2 §3·§6)', () => {
  /**
   * @param {Partial<Record<string, any>>} [patch]
   * @returns {Record<string, any>}
   */
  function shelfWorkspace(patch = {}) {
    return workspace({
      runnable: [
        {
          bead_id: 'A-1',
          title: 'candidate one',
          priority: 1,
          issue_type: 'bug',
          labels: ['infra'],
          queue_placeable: true
        }
      ],
      deferred: [
        {
          bead_id: 'A-9',
          title: 'held one',
          priority: 3,
          issue_type: 'chore',
          labels: ['later'],
          updated_at: 10
        }
      ],
      ...patch
    });
  }

  test('keeps a deferred row out of the candidate lane', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()]);

    expect(lanes.runnable.map((r) => r.id)).toEqual(['A-1']);
    expect(lanes.deferred.map((r) => r.id)).toEqual(['A-9']);
  });

  test('leaves a deferred row untouched by the readiness filter', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, readiness: 'ready' }
    });

    expect(lanes.deferred.map((r) => r.id)).toEqual(['A-9']);
    expect(lanes.runnable_hidden.readiness).toBe(0);
  });

  test('leaves a deferred row untouched by the route filter', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: {
        ...CANDIDATE_FILTER_DEFAULT,
        routes: ['quick_fix']
      }
    });

    expect(lanes.deferred.map((r) => r.id)).toEqual(['A-9']);
  });

  test('hides a deferred row the type filter excludes', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, type: 'bug' }
    });

    expect(lanes.deferred).toEqual([]);
  });

  test('counts priority-hidden candidate and deferred rows under the priority control', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, priorities: [0] }
    });

    expect(lanes.runnable).toEqual([]);
    expect(lanes.deferred).toEqual([]);
    expect(lanes.runnable_hidden.priority).toBe(2);
  });

  test('counts type-hidden candidate and deferred rows under the type control', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, type: 'feature' }
    });

    expect(lanes.runnable).toEqual([]);
    expect(lanes.deferred).toEqual([]);
    expect(lanes.runnable_hidden.type).toBe(2);
  });

  test('attaches a predecessor chip to a deferred row from its blocker ids', () => {
    const lanes = buildLanes(
      [
        shelfWorkspace({
          deferred: [
            {
              bead_id: 'A-9',
              title: 'held one',
              updated_at: 10,
              blocked_by: ['A-1']
            }
          ]
        })
      ],
      [state()]
    );

    expect(lanes.deferred[0].dependency_chips?.predecessors?.[0].label).toBe(
      '⛓ A-1'
    );
  });

  test('keeps a filtered-out deferred row in deferred_all', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, type: 'bug' }
    });

    expect(lanes.deferred).toEqual([]);
    expect(lanes.deferred_all.map((r) => r.id)).toEqual(['A-9']);
  });

  test('counts a type-hidden deferred row under the type control', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, type: 'bug' }
    });

    expect(lanes.deferred).toEqual([]);
    expect(lanes.runnable_hidden.type).toBe(1);
  });

  test('hides an unlabeled candidate when a label filter is on', () => {
    const lanes = buildLanes(
      [
        shelfWorkspace({
          runnable: [{ bead_id: 'A-1', labels: [], queue_placeable: true }],
          deferred: []
        })
      ],
      [state()],
      { candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, labels: ['ops'] } }
    );

    expect(lanes.runnable).toEqual([]);
    expect(lanes.runnable_hidden.label).toBe(1);
  });

  test('dims a queue row whose overlay confirms it has no labels', () => {
    const lanes = buildLanes(
      [
        shelfWorkspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { labels: [] } }
        })
      ],
      [state()],
      { candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, labels: ['ops'] } }
    );

    expect(lanes.queue[0].filter_match).toBe(false);
  });

  test('keeps a queue row without label facts matched by the label filter', () => {
    const lanes = buildLanes(
      [shelfWorkspace({ queue: [{ bead_id: 'A-2' }] })],
      [state()],
      { candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, labels: ['ops'] } }
    );

    expect(lanes.queue[0].filter_match).toBe(true);
  });

  test('counts label-hidden candidate and deferred rows under the label control', () => {
    const lanes = buildLanes([shelfWorkspace()], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, labels: ['ops'] }
    });

    expect(lanes.runnable).toEqual([]);
    expect(lanes.deferred).toEqual([]);
    expect(lanes.runnable_hidden.label).toBe(2);
  });

  test('dims rather than hides a queue row the label filter excludes', () => {
    const lanes = buildLanes(
      [
        shelfWorkspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { labels: ['infra'] } }
        })
      ],
      [state()],
      { candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, labels: ['ops'] } }
    );

    expect(lanes.queue.map((r) => r.id)).toEqual(['A-2']);
    expect(lanes.queue[0].filter_match).toBe(false);
  });

  test('dims a done row the label filter excludes', () => {
    const lanes = buildLanes(
      [
        shelfWorkspace({
          done: [{ bead_id: 'A-3', added_at: 5 }],
          bead_overlay: { 'A-3': { labels: ['infra'] } }
        })
      ],
      [state()],
      { candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, labels: ['ops'] } }
    );

    expect(lanes.done.map((r) => r.id)).toEqual(['A-3']);
    expect(lanes.done[0].filter_match).toBe(false);
  });

  test('treats a queue row with no issue_type as matching the type filter', () => {
    const lanes = buildLanes(
      [shelfWorkspace({ queue: [{ bead_id: 'A-2' }] })],
      [state()],
      { candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, type: 'bug' } }
    );

    expect(lanes.queue[0].filter_match).toBe(true);
  });

  test('attaches no filter verdict when the three axes are untouched', () => {
    const lanes = buildLanes(
      [shelfWorkspace({ queue: [{ bead_id: 'A-2' }] })],
      [state()]
    );

    expect(lanes.queue[0].filter_match).toBe(undefined);
  });

  test('reads issue_type and labels for a queue row from the overlay', () => {
    const lanes = buildLanes(
      [
        shelfWorkspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: { 'A-2': { issue_type: 'epic', labels: ['ops'] } }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].issue_type).toBe('epic');
    expect(lanes.queue[0].labels).toEqual(['ops']);
  });
});

describe('칩 바인딩 판정 재료 (UI-wg68 §5.1)', () => {
  const PRESET = {
    id: 'p1',
    name: '오퍼스 → 클로드',
    applies_to: 'general',
    settings: { impl_runtime: 'claude' }
  };
  const CHIP_PRESETS = {
    bindings: { complex: 'p1', frontend: null, backend: null },
    presets: [PRESET],
    revision: 4
  };

  /**
   * @param {Record<string, string>} exec_pins
   * @returns {any}
   */
  function candidateWithPins(exec_pins) {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [
            runnable('A-1', {
              exec_pins,
              route: 'spec_backed',
              labels: ['complex'],
              complex_reason: 'hard_diagnosis'
            })
          ]
        })
      ],
      [state()]
    );
    return lanes.runnable[0];
  }

  /**
   * @param {any} item
   * @returns {HTMLElement}
   */
  function renderCard(item) {
    const host = document.createElement('div');
    setChipPresetContext(CHIP_PRESETS);
    render(candidateCard(item), host);
    setChipPresetContext(null);
    return host;
  }

  test('reads the row exec_pins as the chip material when no overlay metadata is observed', () => {
    const item = candidateWithPins({ impl_runtime: 'claude' });

    expect(item.chip_metadata).toEqual({ impl_runtime: 'claude' });
  });

  test('draws the applied state from the row exec_pins alone', () => {
    const card = renderCard(
      candidateWithPins({
        impl_runtime: 'claude',
        applied_exec_preset: 'p1',
        chip_preset_source: 'complex'
      })
    );

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.judgement-chip--bound')
    );

    expect(chip.dataset.state).toBe('applied');
  });

  test('draws the unapplied state when the identity keys are absent', () => {
    const card = renderCard(candidateWithPins({ impl_runtime: 'claude' }));

    const chip = /** @type {HTMLElement} */ (
      card.querySelector('.judgement-chip--bound')
    );

    expect(chip.dataset.state).toBe('unapplied');
  });
});

describe('plan 묶음 장식 (UI-ruwu §2)', () => {
  /**
   * @param {string} id
   * @returns {Record<string, any>}
   */
  function planGroup(id) {
    return {
      plan_path: 'plans/2026-09-29-landing.md',
      slug: 'landing',
      index: 1,
      total: 2,
      members: [
        { id, anchor: 'Phase 1', status: 'open', blocked_by: [] },
        { id: 'A-peer', anchor: 'Phase 2', status: 'open', blocked_by: [id] }
      ]
    };
  }

  test('carries the decorated plan group onto a waiting row', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_plan_groups: { 'A-1': planGroup('A-1') }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].plan_group).toEqual(planGroup('A-1'));
  });

  test('carries the decorated plan group onto a running tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 10
            }
          },
          bead_plan_groups: { 'A-1': planGroup('A-1') }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].plan_group).toEqual(planGroup('A-1'));
  });

  test('carries the decorated plan group onto a PR 대기 row', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          bead_plan_groups: { 'A-1': planGroup('A-1') }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].plan_group).toEqual(planGroup('A-1'));
  });

  test('carries the decorated plan group onto a done row', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-1', added_at: 100 }],
          bead_plan_groups: { 'A-1': planGroup('A-1') }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].plan_group).toEqual(planGroup('A-1'));
  });

  test('keeps the plan group a candidate row carries itself', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-9', { plan_group: planGroup('A-9') })]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].plan_group).toEqual(planGroup('A-9'));
  });

  test('keeps the plan group a deferred row carries itself', () => {
    const lanes = buildLanes(
      [
        workspace({
          deferred: [runnable('A-9', { plan_group: planGroup('A-9') })]
        })
      ],
      [state()],
      { groups: 'all' }
    );

    expect(lanes.deferred[0].plan_group).toEqual(planGroup('A-9'));
  });

  test('prefers the row own plan group over the decoration', () => {
    const own = { ...planGroup('A-9'), index: 2 };
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-9', { plan_group: own })],
          bead_plan_groups: { 'A-9': planGroup('A-9') }
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].plan_group?.index).toBe(2);
  });

  test('leaves a bead outside every group without a plan group', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_plan_groups: { 'A-1': planGroup('A-1') }
        })
      ],
      [state()]
    );

    expect(lanes.queue.find((item) => item.id === 'A-2')?.plan_group).toBe(
      undefined
    );
  });

  test('leaves rows without a plan group when the snapshot has no decoration', () => {
    const lanes = buildLanes(
      [workspace({ queue: [{ bead_id: 'A-1' }] })],
      [state()]
    );

    expect(lanes.queue[0].plan_group).toBe(undefined);
  });

  test('reads each repo decoration for that repo only', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'X-1' }],
          bead_plan_groups: { 'X-1': planGroup('X-1') }
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'X-1' }]
        })
      ],
      [state(), state({ root_dir: WS_B, name: 'repo-b' })]
    );

    const by_root = Object.fromEntries(
      lanes.queue.map((item) => [item.root_dir, item.plan_group?.slug])
    );

    expect(by_root).toEqual({ [WS_A]: 'landing', [WS_B]: undefined });
  });
});

describe('session-lane facts (UI-lbm5 §4.6)', () => {
  test('marks a running session-lane tile and withholds its pause', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1,
              session_id: 'sid-1',
              exec: 'session'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0]).toMatchObject({
      exec: 'session',
      can_pause: false
    });
  });

  test('keeps the pause of an ordinary running tile', () => {
    const lanes = buildLanes(
      [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 1,
              session_id: 'sid-1'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.running[0].exec).toBeUndefined();
    expect(lanes.running[0].can_pause).toBe(true);
  });

  test('judges a waiting worker-ineligible row into the session lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: {
            'A-2': { labels: ['worker-ineligible'], metadata: {} }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0]).toMatchObject({
      exec: 'session',
      worker_ineligible: true
    });
  });

  test('carries the session-preferred reason of a waiting row', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: {
            'A-2': {
              labels: ['session-preferred'],
              metadata: { session_preferred_reason: 'user_feedback_loop' }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0]).toMatchObject({
      session_preferred: true,
      session_preferred_reason: 'user_feedback_loop'
    });
  });

  test('judges a waiting session-preferred row without exec_lane into the session lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: {
            'A-2': {
              labels: ['session-preferred'],
              metadata: { session_preferred_reason: 'user_feedback_loop' }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].exec).toBe('session');
  });

  test('keeps a waiting session-preferred row with exec_lane=worker off the session lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-2' }],
          bead_overlay: {
            'A-2': {
              labels: ['session-preferred'],
              metadata: {
                session_preferred_reason: 'user_feedback_loop',
                exec_lane: 'worker'
              }
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].exec).toBeUndefined();
  });

  test('marks PR-wait and done rows of a session-lane attempt', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-3' }],
          done: [{ bead_id: 'A-4', added_at: 5 }],
          attempts: {
            p1: {
              attempt_id: 'p1',
              bead_id: 'A-3',
              status: 'done',
              exec: 'session'
            },
            d1: {
              attempt_id: 'd1',
              bead_id: 'A-4',
              status: 'done',
              finished_at: 4,
              exec: 'session'
            }
          }
        })
      ],
      [state()]
    );

    expect(lanes.pr_wait[0].exec).toBe('session');
    expect(lanes.done[0].exec).toBe('session');
  });

  test('carries the exec lane of a candidate row', () => {
    const lanes = buildLanes(
      [
        workspace({
          runnable: [runnable('A-5', { exec_lane: 'session' })]
        })
      ],
      [state()]
    );

    expect(lanes.runnable[0].exec_lane).toBe('session');
  });
});

describe('Bead attribute fields on every lane (UI-refs §3.3)', () => {
  /** The attribute material of one Bead, the same overlay on every lane. */
  const OVERLAY = {
    labels: ['session-preferred', 'complex', 'frontend'],
    metadata: {
      session_preferred_reason: 'external_roundtrip',
      exec_lane: 'session',
      complex_reason: 'hard_diagnosis',
      applied_exec_preset: 'p1'
    }
  };

  /**
   * @param {any} item
   * @returns {Record<string, unknown>}
   */
  function attributesOf(item) {
    return Object.fromEntries(
      BEAD_ATTRIBUTE_KEYS.filter((key) => item[key] !== undefined).map(
        (key) => [key, item[key]]
      )
    );
  }

  test('carries the same attribute fields on the waiting, running, PR-wait and done items', () => {
    const lanes = buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-q' }],
          pr_wait: [{ bead_id: 'A-p' }],
          done: [{ bead_id: 'A-d', added_at: 5 }],
          attempts: {
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-r',
              status: 'running',
              started_at: 1,
              session_id: 'sid-1'
            }
          },
          bead_overlay: {
            'A-q': OVERLAY,
            'A-r': OVERLAY,
            'A-p': OVERLAY,
            'A-d': OVERLAY
          }
        })
      ],
      [state()]
    );

    const items = [
      lanes.queue[0],
      lanes.running[0],
      lanes.pr_wait[0],
      lanes.done[0]
    ];

    for (const item of items) {
      expect(attributesOf(item)).toEqual({
        labels: OVERLAY.labels,
        chip_metadata: OVERLAY.metadata,
        complex_reason: 'hard_diagnosis',
        session_preferred: true,
        session_preferred_reason: 'external_roundtrip',
        exec_lane: 'session'
      });
    }
  });

  test('judges worker-ineligible from the snapshot labels when the overlay has no metadata', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-d', added_at: 5 }],
          bead_labels: { 'A-d': ['worker-ineligible'] }
        })
      ],
      [state()]
    );

    expect(attributesOf(lanes.done[0])).toEqual({
      labels: ['worker-ineligible'],
      worker_ineligible: true
    });
  });

  test('leaves the metadata judgments out while the metadata is unobserved', () => {
    const lanes = buildLanes(
      [
        workspace({
          pr_wait: [{ bead_id: 'A-p' }],
          bead_overlay: { 'A-p': { labels: ['session-preferred'] } }
        })
      ],
      [state()]
    );

    expect(attributesOf(lanes.pr_wait[0])).toEqual({
      labels: ['session-preferred']
    });
  });

  test('keeps the 세션 exec chip material off a done item the overlay judges session', () => {
    const lanes = buildLanes(
      [
        workspace({
          done: [{ bead_id: 'A-d', added_at: 5 }],
          bead_overlay: { 'A-d': OVERLAY }
        })
      ],
      [state()]
    );

    expect(lanes.done[0].exec_lane).toBe('session');
    expect(lanes.done[0].exec).toBeUndefined();
  });
});

describe('beadAttributeFields (UI-refs §3.3)', () => {
  test('folds session-preferred under worker-ineligible', () => {
    const fields = beadAttributeFields(
      ['worker-ineligible', 'session-preferred'],
      { session_preferred_reason: 'external_roundtrip' }
    );

    expect(fields).toEqual({ worker_ineligible: true, exec_lane: 'session' });
  });

  test('judges nothing without a label array', () => {
    const fields = beadAttributeFields(undefined, { complex_reason: 'x' });

    expect(fields).toEqual({});
  });
});

describe('점유 행 배지 (UI-ey6v §3.2)', () => {
  /**
   * A serial lane that A-1 occupies, as `lane_states` reports it.
   *
   * @param {Record<string, any>} attempts
   * @param {Record<string, any>} [patch]
   * @returns {any}
   */
  function occupiedLane(attempts, patch = {}) {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [{ id: 's1', entries: [] }],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          attempts,
          ...patch
        })
      ],
      [state()]
    );
    return lanes.queue_groups[0].sublanes.serial[0];
  }

  /**
   * @param {Record<string, any>} fields
   * @returns {Record<string, any>}
   */
  function attemptOf(fields) {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        started_at: 10,
        finished_at: 20,
        ...fields
      }
    };
  }

  test.each(['retry_wait', 'failed'])(
    'shows why a restored window holds a %s attempt on its card',
    (status) => {
      const attempts = attemptOf({
        status,
        cause: 'session_failed:session_exited',
        restored_window: 'blocked',
        retry: { attempts: 1, max: 3, next_at: 5000 },
        attempt_failure_resume_pending: status === 'failed'
      });
      const lanes = buildLanes([workspace({ attempts })], [state()]);
      const host = document.createElement('div');

      render(runningTile(runningTileInput(lanes.running[0]), 5000), host);

      expect(host.textContent).toContain('복원된 창을 닫아 주세요');
      expect(lanes.running[0].run_state).toBe(status);
    }
  );

  test('keeps the restored window reason when the server also reports the retry wait', () => {
    const attempts = attemptOf({
      status: 'retry_wait',
      cause: 'session_failed:session_exited',
      restored_window: 'blocked',
      retry: { attempts: 1, max: 3, next_at: 5000 }
    });
    const lanes = buildLanes(
      [
        workspace({
          attempts,
          wait_reasons: [
            {
              kind: 'retry_wait',
              subject: { root_dir: WS_A, bead_id: 'A-1' },
              headline: '재시도 예약',
              release: '예약 시각에 자동 재시도',
              verdict: 'waiting',
              actions: [],
              targets: [],
              notify_plan: { on_complete: 'none', on_overdue: 'none' }
            }
          ]
        })
      ],
      [state()]
    );
    const host = document.createElement('div');

    render(runningTile(runningTileInput(lanes.running[0]), 5000), host);

    expect(host.textContent).toContain('복원된 창을 닫아 주세요');
    expect(lanes.running[0].wait_reasons).toHaveLength(1);
  });

  test.each(['failed', 'retry_wait'])(
    'W4 identifies an unanswered question without asking to close a %s conversation',
    (status) => {
      const attempts = attemptOf({
        status,
        cause: 'session_failed:session_exited',
        restored_window: 'blocked',
        restored_window_reason: 'question_pending',
        retry: { attempts: 1, max: 3, next_at: 5000 },
        attempt_failure_resume_pending: status === 'failed'
      });
      const lanes = buildLanes([workspace({ attempts })], [state()]);
      const host = document.createElement('div');

      render(runningTile(runningTileInput(lanes.running[0]), 5000), host);

      expect(host.textContent).toMatch(/질문[\s\S]*답/);
      expect(host.textContent).not.toContain('닫아 주세요');
    }
  );

  test.each([
    ['hub_unconfirmed', '세션 연결 확인 필요'],
    ['session_unconfirmed', '세션 연결 확인 필요'],
    ['result_unconfirmed_notified', '결과 확인 필요']
  ])(
    'shows %s in the shared running tile without releasing the slot',
    (flag, label) => {
      const attempts = attemptOf({
        status: 'running',
        finished_at: null,
        runner: 'codex',
        transport: 'hub',
        [flag]: true
      });
      const lanes = buildLanes([workspace({ attempts })], [state()]);
      const host = document.createElement('div');

      render(runningTile(runningTileInput(lanes.running[0]), 5000), host);

      expect(host.querySelector('.rtile__elapsed')?.textContent).toContain(
        label
      );
      expect(lanes.running[0].run_state).toBe('running');
    }
  );

  test('labels each occupant status with its own badge', () => {
    /** @type {Array<[Record<string, any>, string]>} */
    const table = [
      [{ status: 'running', finished_at: null }, '실행 중 · 점유'],
      [{ status: 'paused', finished_at: null }, '일시정지 · 점유'],
      [{ status: 'failed' }, '실패 · 점유 유지'],
      [{ status: 'failed', dismissed_at: 30 }, '실패 · 점유 유지'],
      [{ status: 'orphaned' }, '실패 · 점유 유지'],
      [{ status: 'parked', cause: 'session_parked' }, '확인 필요 · 점유'],
      [{ status: 'parked', dismissed_at: 30 }, '확인 필요 · 점유'],
      [{ status: 'retry_wait' }, '재시도 대기 · 점유'],
      [
        { status: 'paused', cause: 'provider_outage:rate_limit' },
        '공급자 보류 · 점유'
      ],
      [{ status: 'superseded' }, '점유'],
      [{ status: 'waiting', cause: 'base_moved' }, '대기 · 점유']
    ];

    const badges = table.map(
      ([fields]) => occupiedLane(attemptOf(fields)).occupants[0].badge
    );

    expect(badges).toEqual(table.map(([, badge]) => badge));
  });

  test('labels a pr_wait occupant with its PR badge', () => {
    const lane = occupiedLane(attemptOf({ status: 'done' }), {
      pr_wait: [{ bead_id: 'A-1' }]
    });

    expect(lane.occupants[0].badge).toBe('PR 대기 · 점유');
  });

  test('labels a pr_wait occupant with an active discard as discarding', () => {
    const lane = occupiedLane(attemptOf({ status: 'done' }), {
      pr_wait: [{ bead_id: 'A-1' }],
      discard_operations: {
        op1: {
          operation_id: 'op1',
          bead_id: 'A-1',
          attempt_id: 't1',
          phase: 'requested',
          requested_at: 40
        }
      }
    });

    expect(lane.occupants[0].badge).toBe('폐기 중 · 점유');
  });

  test('labels an occupant with no attempt material as plain 점유', () => {
    const lane = occupiedLane({});

    expect(lane.occupants[0].badge).toBe('점유');
  });

  test('labels an occupant with an active discard before its attempt status', () => {
    const lane = occupiedLane(attemptOf({ status: 'failed' }), {
      discard_operations: {
        op1: {
          operation_id: 'op1',
          bead_id: 'A-1',
          attempt_id: 't1',
          phase: 'requested',
          requested_at: 40
        }
      }
    });

    expect(lane.occupants[0].badge).toBe('폐기 중 · 점유');
  });

  test('ignores a finished discard when labeling an occupant', () => {
    const lane = occupiedLane(attemptOf({ status: 'failed' }), {
      discard_operations: {
        op1: {
          operation_id: 'op1',
          bead_id: 'A-1',
          attempt_id: 't1',
          phase: 'done',
          requested_at: 40
        }
      }
    });

    expect(lane.occupants[0].badge).toBe('실패 · 점유 유지');
  });

  test('draws no occupant row for a bead whose latest attempt is a prerequisite wait', () => {
    const lanes = buildLanes(
      [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          // The server's occupancy for this history (`activeLaneLineages`).
          lane_states: { s1: { occupied_by: [] } },
          attempts: {
            old: {
              attempt_id: 'old',
              bead_id: 'A-1',
              status: 'failed',
              serial_lane_id: 's1',
              started_at: 10,
              finished_at: 20
            },
            wait: {
              attempt_id: 'wait',
              bead_id: 'A-1',
              status: 'waiting',
              cause: 'prerequisite_unmet',
              serial_lane_id: 's1',
              started_at: 30,
              finished_at: 40
            }
          }
        })
      ],
      [state()]
    );

    const lane = lanes.queue_groups[0].sublanes.serial[0];
    expect({
      occupants: lane.occupants,
      items: lane.items.map((item) => item.id),
      running: lanes.running.map((item) => item.id)
    }).toEqual({ occupants: [], items: ['A-1'], running: [] });
  });
});

describe('실행 중 타일의 직렬 자리 표시 (UI-2oef)', () => {
  /**
   * A recovery wait at the head of serial lane s2, without a server lease.
   *
   * @param {Record<string, any>} [patch]
   */
  function recoveryWorkspace(patch = {}) {
    return workspace({
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's2', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
      ],
      lane_states: { s2: { occupied_by: [] } },
      bead_titles: { 'A-1': '복귀 대기 작업' },
      attempts: {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'waiting',
          cause: 'session_recovery_wait',
          serial_lane_id: 's2',
          started_at: 10,
          finished_at: 20
        }
      },
      ...patch
    });
  }

  test('keeps a recovery wait visible in its serial lane beside its running tile', () => {
    const snapshot = recoveryWorkspace();

    const lanes = buildLanes([snapshot], [state()]);

    const lane = lanes.queue_groups[0].sublanes.serial[1];
    expect(lane.occupants).toEqual([
      { id: 'A-1', title: '복귀 대기 작업', badge: '대기 · 점유' }
    ]);
    expect(lane.items.map((item) => [item.id, item.queue_index])).toEqual([
      ['A-2', 1]
    ]);
    expect(lane.occupied_by).toEqual([]);
    expect(lane.raw_length).toBe(2);
    expect(lanes.running.map((item) => [item.id, item.run_state])).toEqual([
      ['A-1', 'waiting']
    ]);
    expect(snapshot.lane_states.s2.occupied_by).toEqual([]);
  });

  test('projects the existing confirmation controls for an unconfirmed Codex Agy review wait', () => {
    const snapshot = recoveryWorkspace();
    Object.assign(snapshot.attempts.t1, {
      runner: 'codex',
      session_id: 'codex-review-session',
      cause_detail: {
        recovery: { reason: 'provider', disposition: 'wait' },
        agy_review: {
          codex_review: true,
          state: 'unconfirmed',
          reason: 'review_source_pending'
        }
      }
    });
    const { wait_reasons } = judgeWaitReasons({
      root_dir: WS_A,
      queue: /** @type {any} */ (snapshot),
      now: 30
    });

    const [item] = buildLanes(
      [{ ...snapshot, wait_reasons }],
      [state()]
    ).running;

    expect(item.run_state).toBe('waiting');
    expect(runningTileInput(item)).toMatchObject({
      resolve_action: true,
      handoff_action: true,
      handoff_op: 'worker-attempt-resume',
      handoff_attempt_id: 't1'
    });
  });

  test('keeps a prerequisite wait without a tile as a waiting row', () => {
    const snapshot = recoveryWorkspace();
    snapshot.attempts.t1.cause = 'prerequisite_unmet';

    const lanes = buildLanes([snapshot], [state()]);

    const lane = lanes.queue_groups[0].sublanes.serial[1];
    expect(lane.occupants).toEqual([]);
    expect(lane.items.map((item) => item.id)).toEqual(['A-1', 'A-2']);
    expect(lanes.running).toEqual([]);
  });

  test('projects a server occupant with a running tile only once', () => {
    const snapshot = recoveryWorkspace();
    snapshot.attempts.t1.status = 'running';
    snapshot.lane_states.s2.occupied_by = ['A-1'];

    const lanes = buildLanes([snapshot], [state()]);

    const lane = lanes.queue_groups[0].sublanes.serial[1];
    expect(lane.occupants).toEqual([
      { id: 'A-1', title: '복귀 대기 작업', badge: '실행 중 · 점유' }
    ]);
    expect(lane.items.map((item) => item.id)).toEqual(['A-2']);
    expect(lane.occupied_by).toEqual(['A-1']);
  });

  test('keeps a serial lane containing only a recovery ghost expanded', () => {
    const snapshot = recoveryWorkspace({
      serial_lane_count: 1,
      serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
      lane_states: { s1: { occupied_by: [] } }
    });
    snapshot.attempts.t1.serial_lane_id = 's1';

    const lanes = buildLanes([snapshot], [state()]);

    const group = lanes.queue_groups[0];
    expect(group.sublanes.serial.map((lane) => lane.id)).toEqual(['s1']);
    expect(group.configured_serial?.[0].empty).toBeUndefined();
    expect(group.sublanes.serial[0].raw_length).toBe(1);
  });

  test('keeps a recovery ghost visible past the configured serial lane count', () => {
    const snapshot = recoveryWorkspace({
      serial_lane_count: 1,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [{ bead_id: 'A-1' }] }
      ]
    });

    const lanes = buildLanes([snapshot], [state()]);

    expect(
      lanes.queue_groups[0].sublanes.serial.map((lane) => lane.id)
    ).toEqual(['s2']);
  });

  test('tags a recovery ghost without label facts as matched in both serial lane projections', () => {
    const snapshot = recoveryWorkspace();

    const lanes = buildLanes([snapshot], [state()], {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, labels: ['ops'] }
    });

    const group = lanes.queue_groups[0];
    expect(group.sublanes.serial[1].occupants[0].filter_match).toBe(true);
    expect(group.configured_serial?.[1].occupants[0].filter_match).toBe(true);
  });
});

describe('구현 도중 선행 대기 타일 (UI-ey6v §3.3)', () => {
  /**
   * A prerequisite wait that committed work before it stopped.
   *
   * @param {Record<string, any>} [patch]
   * @returns {Record<string, any>}
   */
  function committedWait(patch = {}) {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'waiting',
        started_at: 10,
        finished_at: 20,
        cause: 'prerequisite_unmet',
        base_oid: 'base',
        head_oid: 'head',
        cause_detail: {
          summary: '선행 B-9 미충족으로 멈췄습니다',
          blockers: [{ id: 'B-9', rig: null, status: 'open' }],
          bead_status: 'open'
        },
        ...patch
      }
    };
  }

  /**
   * @param {Record<string, any>} attempts
   * @param {Record<string, any>} [patch]
   */
  function drawnLanes(attempts, patch = {}) {
    return buildLanes(
      [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-1': ['B-9'] },
          attempts,
          ...patch
        })
      ],
      [state()]
    );
  }

  /**
   * Which of the two surfaces drew A-1.
   *
   * @param {ReturnType<typeof buildLanes>} lanes
   */
  function surfaces(lanes) {
    return {
      running: lanes.running.map((item) => item.id),
      queue: lanes.queue.map((item) => item.id)
    };
  }

  test('draws a tile for a prerequisite wait with commits while a blocker is open', () => {
    const lanes = drawnLanes(committedWait());

    expect(surfaces(lanes)).toEqual({ running: ['A-1'], queue: [] });
    expect(lanes.running[0]).toMatchObject({
      run_state: 'waiting',
      blocked_by: ['B-9'],
      badges: ['⛓ 선행 대기'],
      can_resume: false,
      can_pause: false
    });
  });

  test('draws a tile when the attempt has no base_oid and has a head', () => {
    const lanes = drawnLanes(committedWait({ base_oid: null }));

    expect(surfaces(lanes)).toEqual({ running: ['A-1'], queue: [] });
  });

  test('keeps the waiting row for a prerequisite wait without commits', () => {
    const lanes = drawnLanes(committedWait({ head_oid: 'base' }));

    expect(surfaces(lanes)).toEqual({ running: [], queue: ['A-1'] });
  });

  test('keeps the waiting row for an old record without head_oid', () => {
    const lanes = drawnLanes(committedWait({ head_oid: undefined }));

    expect(surfaces(lanes)).toEqual({ running: [], queue: ['A-1'] });
  });

  test('returns to the waiting row once every blocker closes', () => {
    const lanes = drawnLanes(committedWait(), {
      bead_blocked_by: { 'A-1': [] }
    });

    expect(surfaces(lanes)).toEqual({ running: [], queue: ['A-1'] });
    expect(
      lanes.queue[0].dependency_chips?.released?.map((chip) => chip.id)
    ).toEqual(['B-9']);
  });

  test('treats frozen blockers as open when bead_blocked_by has no key', () => {
    const lanes = drawnLanes(committedWait(), { bead_blocked_by: {} });

    expect(surfaces(lanes)).toEqual({ running: ['A-1'], queue: [] });
    expect(lanes.running[0].blocked_by).toEqual(['B-9']);
  });

  test('treats admission blockers as open when bead_blocked_by has no key and no frozen list exists', () => {
    const lanes = drawnLanes(committedWait({ cause_detail: {} }), {
      bead_blocked_by: {},
      admission: {
        'A-1': {
          reason: 'prerequisite_unmet',
          blockers: [{ id: 'B-8', rig: null, status: 'open' }],
          at: 1
        }
      }
    });

    expect(surfaces(lanes)).toEqual({ running: ['A-1'], queue: [] });
    expect(lanes.running[0].blocked_by).toEqual(['B-8']);
  });

  test('keeps the waiting row when nothing names an open blocker', () => {
    const lanes = drawnLanes(committedWait({ cause_detail: {} }), {
      bead_blocked_by: {}
    });

    expect(surfaces(lanes)).toEqual({ running: [], queue: ['A-1'] });
  });

  test('hides the lane row while the tile stands', () => {
    const lanes = drawnLanes(committedWait(), {
      queue: [],
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
      ]
    });

    const lane = lanes.queue_groups[0].sublanes.serial[0];
    expect({
      items: lane.items.map((item) => item.id),
      raw_length: lane.raw_length,
      queue_index: lane.items[0].queue_index
    }).toEqual({ items: ['A-2'], raw_length: 2, queue_index: 1 });
  });

  test('leaves slots and running counts unchanged by the prerequisite wait tile', () => {
    const attempts = committedWait();

    const group = /** @type {any} */ (
      drawnLanes(attempts).groups_by_root.get(WS_A)
    );
    const { winners } = activeAttemptStates(attempts, new Map());

    expect({
      live_count: group.live_count,
      over_cap: group.over_cap,
      seated: winners.has('A-1'),
      active: activeBeadIds(attempts, new Map()).has('A-1')
    }).toEqual({
      live_count: 0,
      over_cap: false,
      seated: false,
      active: false
    });
  });

  test('agrees with the running lane membership the placement judgment reads', () => {
    const attempts = committedWait();

    const open = runningLaneBeadIds({
      attempts,
      bead_blocked_by: { 'A-1': ['B-9'] }
    });
    const closed = runningLaneBeadIds({
      attempts,
      bead_blocked_by: { 'A-1': [] }
    });

    expect([[...open], [...closed]]).toEqual([['A-1'], []]);
  });
});

describe('paused row material (UI-6kj0 §3.1)', () => {
  /**
   * @param {Record<string, any>} [over]
   * @returns {Record<string, any>}
   */
  function pausedAttempts(over = {}) {
    return {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'paused',
        started_at: 5,
        session_id: 's',
        ...over
      }
    };
  }

  test("marks a person's own pause as the paused row", () => {
    const map = activeByBead(pausedAttempts(), new Map());

    expect(map.get('A-1')?.user_paused).toBe(true);
  });

  test.each([
    ['an account preempt', { cause: 'account_preempt:one@example.com' }],
    ['a session-lane run', { exec: 'session' }]
  ])('leaves %s off the paused row', (_label, over) => {
    const map = activeByBead(pausedAttempts(over), new Map());

    expect(map.get('A-1')?.run_state).toBe('paused');
    expect(map.get('A-1')?.user_paused).toBeUndefined();
  });

  test.each([
    [true, 'allowed'],
    [false, 'refused']
  ])(
    'projects a closed takeover with handback_allowed %s as %s',
    (handback_allowed, expected) => {
      const attempts = pausedAttempts({
        cause_detail: {
          conversation: { ended_by: 'takeover', handback_allowed }
        }
      });

      const map = activeByBead(attempts, new Map());

      expect(map.get('A-1')?.paused_handback).toBe(expected);
    }
  );

  test('carries the paused conversation refusal onto the row', () => {
    const attempts = pausedAttempts({
      cause_detail: { conversation: { refusal: 'bd_unavailable' } }
    });

    const map = activeByBead(attempts, new Map());

    expect(map.get('A-1')?.paused_refusal).toBe('bd_unavailable');
  });
});

describe('material of what a Bead is to other work (UI-ntsg §4·§5)', () => {
  const PREREQUISITE = { kind: 'prerequisite', source_id: 'A-src' };
  const FOLLOWUP = { kind: 'followup', source_id: 'A-src' };
  const LANED = {
    queue: [{ bead_id: 'A-q' }],
    pr_wait: [{ bead_id: 'A-p' }],
    done: [{ bead_id: 'A-d', added_at: 5 }],
    session_done: [{ id: 'A-s', title: 'A-s', done_at: 6 }],
    runnable: [runnable('A-c')],
    deferred: [{ bead_id: 'A-f', title: 'A-f' }],
    attempts: {
      r1: {
        attempt_id: 'r1',
        bead_id: 'A-r',
        status: 'running',
        started_at: 1,
        session_id: 'sid-1'
      }
    }
  };

  /**
   * @param {any} lanes
   * @param {string} field
   * @returns {Record<string, unknown>}
   */
  function fieldByBead(lanes, field) {
    return Object.fromEntries(
      [
        ...lanes.runnable,
        ...lanes.deferred,
        ...lanes.queue,
        ...lanes.running,
        ...lanes.pr_wait,
        ...lanes.done
      ].map((item) => [item.id, item[field]])
    );
  }

  test('carries the verdict of the snapshot on the item of every lane', () => {
    const lanes = buildLanes(
      [
        workspace({
          ...LANED,
          bead_origins: {
            'A-c': FOLLOWUP,
            'A-f': FOLLOWUP,
            'A-q': PREREQUISITE,
            'A-r': PREREQUISITE,
            'A-p': FOLLOWUP,
            'A-d': PREREQUISITE
          }
        })
      ],
      [state()]
    );

    expect(fieldByBead(lanes, 'bead_origin')).toEqual({
      'A-c': FOLLOWUP,
      'A-f': FOLLOWUP,
      'A-q': PREREQUISITE,
      'A-r': PREREQUISITE,
      'A-p': FOLLOWUP,
      'A-d': PREREQUISITE,
      'A-s': undefined
    });
  });

  test('keeps the verdict a Bead closed outside the lanes brings on its row', () => {
    const lanes = buildLanes(
      [
        workspace({
          session_done: [
            { id: 'A-s', title: 'A-s', done_at: 6, bead_origin: FOLLOWUP }
          ]
        })
      ],
      [state()]
    );

    expect(lanes.done[0].bead_origin).toEqual(FOLLOWUP);
  });

  test('tells the prerequisites a person has to queue from the work that waits', () => {
    const root_dir = workspace({}).root_dir;
    const small = {
      bead_id: 'A-c',
      root_dir,
      originals: [
        { bead_id: 'A-q', root_dir },
        { bead_id: 'Z-1', root_dir: '/elsewhere' }
      ]
    };

    const lanes = buildLanes(
      [
        workspace({
          ...LANED,
          direct_placement: { 'A-c': [small], 'A-q': [small] }
        })
      ],
      [state()]
    );

    expect(lanes.queue[0].unplaced_prerequisites).toEqual(['A-c']);
    expect(lanes.queue[0].placement_waiters).toBeUndefined();
    expect(lanes.runnable[0].placement_waiters).toEqual(['A-q', 'Z-1']);
    expect(lanes.runnable[0].unplaced_prerequisites).toBeUndefined();
  });

  test('leaves every field out without material', () => {
    const lanes = buildLanes([workspace(LANED)], [state()]);

    for (const field of [
      'bead_origin',
      'unplaced_prerequisites',
      'placement_waiters'
    ]) {
      expect(new Set(Object.values(fieldByBead(lanes, field)))).toEqual(
        new Set([undefined])
      );
    }
  });
});
