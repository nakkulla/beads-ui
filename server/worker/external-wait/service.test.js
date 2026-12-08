import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../../test/remove-temp-dir.js';
import { createExternalWaitObserver } from './observer.js';
import { createExternalWaitService } from './service.js';
import { createExternalWaitStore } from './store.js';

const WORKSPACE = '/tmp/external-wait-service';
const TIMESTAMP = '2026-09-21T00:00:00.000Z';
/** @type {string} */
let tmp_state;
/** @type {ReturnType<typeof createExternalWaitStore>} */
let store;
/** @type {ReturnType<typeof createExternalWaitService>} */
let service;
let timestamp = Date.parse(TIMESTAMP);
const observer = { observeRecord: vi.fn(), withOperationLock: vi.fn() };
const bd = { setExternalWait: vi.fn(), unsetExternalWait: vi.fn() };
const resume = vi.fn();

/** @returns {import('./store.js').WaitInput} */
function input() {
  return {
    root_dir: WORKSPACE,
    bead_id: 'UI-test',
    owner: {
      kind: 'session',
      session_ref: 'codex:session',
      session_pid: 123,
      session_start: TIMESTAMP
    },
    worktree: WORKSPACE,
    execution_sha: 'a'.repeat(40),
    jobs: [
      {
        adapter: 'process',
        pid: 123,
        submitted_at: TIMESTAMP,
        workdir: WORKSPACE,
        log_path: '/tmp/wait.log'
      }
    ]
  };
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-wait-service-'));
  vi.stubEnv('XDG_STATE_HOME', tmp_state);
  timestamp = Date.parse(TIMESTAMP);
  vi.resetAllMocks();
  store = createExternalWaitStore({ now: () => timestamp });
  observer.observeRecord.mockImplementation(async (workspace, wait_id) =>
    store.get(workspace, wait_id)
  );
  resume.mockResolvedValue({ ok: true, attempt_id: 'attempt-resumed' });
  service = createExternalWaitService({
    store,
    observer,
    bd,
    resume,
    now: () => timestamp,
    hold_turn_ms: 10,
    poll_interval_ms: 5,
    wait: async (ms) => {
      timestamp += ms;
    }
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(tmp_state);
});

test('exhausts three hold turns and detaches the fourth without observing', async () => {
  const record = store.insert(WORKSPACE, input());

  for (let turn = 1; turn <= 3; turn += 1) {
    const result = await service.hold(WORKSPACE, record.wait_id);

    expect(result).toMatchObject({
      state: 'running',
      budget: { turns_used: turn }
    });
    expect(store.get(WORKSPACE, record.wait_id)).toMatchObject({
      stage: 'hold'
    });
  }
  const observations = observer.observeRecord.mock.calls.length;

  const result = await service.hold(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({
    state: 'detached',
    budget: { turns_total: 3, turns_used: 3 }
  });
  expect(observer.observeRecord).toHaveBeenCalledTimes(observations);
  expect(bd.setExternalWait).toHaveBeenCalledExactlyOnceWith(
    WORKSPACE,
    'UI-test',
    record.wait_id
  );
});

test('finishes a hold without starting a resume', async () => {
  const record = store.insert(WORKSPACE, input());
  observer.observeRecord.mockImplementationOnce(async (workspace, wait_id) =>
    store.update(workspace, wait_id, (current) => {
      current.stage = 'done';
    })
  );

  const result = await service.hold(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ state: 'done', budget: { turns_used: 1 } });
  expect(resume).not.toHaveBeenCalled();
  expect(bd.setExternalWait).not.toHaveBeenCalled();
});

test.each([0, 1, 3])(
  'gate-r1 #3 returns a completion recorded between hold calls with %s turns used',
  async (turns_used) => {
    const record = store.insert(WORKSPACE, {
      ...input(),
      budget: { turns_total: 3, turns_used }
    });
    store.update(WORKSPACE, record.wait_id, (current) => {
      current.stage = 'done';
    });

    const result = await service.hold(WORKSPACE, record.wait_id);

    expect(result).toMatchObject({
      state: 'done',
      budget: { turns_total: 3, turns_used }
    });
    expect(observer.observeRecord).not.toHaveBeenCalled();
    expect(bd.setExternalWait).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  }
);

test('gate-r1 #6 waits until the Slurm observation is due while polling stored completion', async () => {
  const record = store.insert(WORKSPACE, {
    ...input(),
    next_observation_at: new Date(timestamp + 120000).toISOString(),
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '123',
        submitted_at: TIMESTAMP,
        log_path: '/tmp/job.log',
        expected: ['out']
      }
    ]
  });
  /** @type {number[]} */
  const sleeps = [];
  observer.observeRecord.mockImplementationOnce(async (workspace, wait_id) => {
    expect(timestamp).toBe(Date.parse(TIMESTAMP) + 120000);
    return store.update(workspace, wait_id, (current) => {
      current.stage = 'done';
    });
  });
  service = createExternalWaitService({
    store,
    observer,
    bd,
    now: () => timestamp,
    hold_turn_ms: 300000,
    wait: async (ms) => {
      sleeps.push(ms);
      timestamp += ms;
    }
  });

  const result = await service.hold(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ state: 'done' });
  expect(observer.observeRecord).toHaveBeenCalledTimes(1);
  expect(sleeps).toEqual([30000, 30000, 30000, 30000]);
});

test('gate-r1 #6 honors observer error backoff throughout a hold', async () => {
  const record = store.insert(WORKSPACE, input());
  /** @type {number[]} */
  const observations = [];
  const real_observer = createExternalWaitObserver({
    store,
    listWorkspaces: () => [WORKSPACE],
    now: () => timestamp,
    run: async () => {
      observations.push((timestamp - Date.parse(TIMESTAMP)) / 1000);
      return { code: 2, stdout: '', stderr: 'probe failed' };
    }
  });
  service = createExternalWaitService({
    store,
    observer: real_observer,
    bd,
    now: () => timestamp,
    hold_turn_ms: 1380001,
    wait: async (ms) => {
      timestamp += ms;
    }
  });

  const result = await service.hold(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ state: 'running' });
  expect(observations).toEqual([0, 60, 180, 480, 1380]);
});

test('gate-r1 #6 wakes at the due time before the next thirty-second poll', async () => {
  const record = store.insert(WORKSPACE, {
    ...input(),
    next_observation_at: new Date(timestamp + 45000).toISOString()
  });
  /** @type {number[]} */
  const sleeps = [];
  observer.observeRecord.mockImplementationOnce(async (workspace, wait_id) =>
    store.update(workspace, wait_id, (current) => {
      current.stage = 'done';
    })
  );
  service = createExternalWaitService({
    store,
    observer,
    bd,
    now: () => timestamp,
    hold_turn_ms: 60000,
    wait: async (ms) => {
      sleeps.push(ms);
      timestamp += ms;
    }
  });

  await service.hold(WORKSPACE, record.wait_id);

  expect(sleeps).toEqual([30000, 15000]);
});

test('gate-r1 #6 returns stored completion before the next observation is due', async () => {
  const record = store.insert(WORKSPACE, {
    ...input(),
    next_observation_at: new Date(timestamp + 120000).toISOString()
  });
  service = createExternalWaitService({
    store,
    observer,
    bd,
    now: () => timestamp,
    hold_turn_ms: 300000,
    wait: async (ms) => {
      timestamp += ms;
      store.update(WORKSPACE, record.wait_id, (current) => {
        current.stage = 'done';
      });
    }
  });

  const result = await service.hold(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ state: 'done' });
  expect(observer.observeRecord).not.toHaveBeenCalled();
});

test('returns stopped when a concurrent stop ends the hold', async () => {
  const record = store.insert(WORKSPACE, input());
  observer.observeRecord.mockImplementationOnce(async () =>
    service.stop(WORKSPACE, record.wait_id)
  );

  const result = await service.hold(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ state: 'stopped' });
  expect(resume).not.toHaveBeenCalled();
});

test('keeps the metadata key absent when stop races with detachment', async () => {
  const record = store.insert(WORKSPACE, {
    ...input(),
    budget: { turns_total: 3, turns_used: 3 }
  });
  /** @type {()=>void} */
  let release = () => {};
  const pending = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  /** @type {string|null} */
  let metadata_key = null;
  bd.setExternalWait.mockImplementationOnce(async () => {
    await pending;
    metadata_key = record.wait_id;
  });
  bd.unsetExternalWait.mockImplementationOnce(async () => {
    metadata_key = null;
  });

  const holding = service.hold(WORKSPACE, record.wait_id);
  const stopping = service.stop(WORKSPACE, record.wait_id);
  release();
  await Promise.all([holding, stopping]);

  expect(store.get(WORKSPACE, record.wait_id)).toMatchObject({
    stage: 'stopped'
  });
  expect(metadata_key).toBeNull();
});

test.each(['done', 'detached', 'hold'])(
  'registers the %s decision from the first observation',
  async (decision) => {
    const body = input();
    body.jobs = [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '123',
        submitted_at: TIMESTAMP,
        log_path: '/tmp/job.log',
        expected: ['result.txt']
      }
    ];
    observer.observeRecord.mockImplementationOnce(async (workspace, wait_id) =>
      store.update(workspace, wait_id, (record) => {
        record.jobs[0].state = decision === 'detached' ? 'PENDING' : 'RUNNING';
        record.jobs[0].time_limit_seconds = 60;
        record.jobs[0].run_time_seconds = 0;
        if (decision === 'done') {
          record.jobs[0].terminal = {
            exit_code: 0,
            evidence: 'rc_line',
            expected_results: [],
            recovery_needed: false,
            completed_at: TIMESTAMP
          };
          record.stage = 'done';
        }
      })
    );

    const result = await service.register(WORKSPACE, body);

    expect(result).toMatchObject({
      ok: true,
      decision,
      jobs: [{ adapter: 'slurm', job_id: '123' }]
    });
    expect(store.findByBead(WORKSPACE, 'UI-test')?.stage || 'done').toBe(
      decision
    );
    expect(observer.observeRecord).toHaveBeenCalledTimes(1);
    expect(bd.setExternalWait).toHaveBeenCalledTimes(
      decision === 'detached' ? 1 : 0
    );
  }
);

test('registers an empty job list as done', async () => {
  const result = await service.register(WORKSPACE, { ...input(), jobs: [] });

  expect(result).toMatchObject({ ok: true, decision: 'done', jobs: [] });
  expect(store.list(WORKSPACE)[0].stage).toBe('done');
});

test.each(['register', 'hold'])(
  'keeps the record detached after a %s metadata failure',
  async (method) => {
    bd.setExternalWait.mockRejectedValueOnce(new Error('readback mismatch'));
    const body = input();
    let wait_id = '';
    if (method === 'hold') {
      wait_id = store.insert(WORKSPACE, {
        ...body,
        budget: { turns_total: 3, turns_used: 3 }
      }).wait_id;
    } else {
      body.jobs = [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '123',
          submitted_at: TIMESTAMP,
          log_path: '/tmp/job.log',
          expected: ['out']
        }
      ];
      observer.observeRecord.mockImplementationOnce(async (workspace, id) =>
        store.update(workspace, id, (record) => {
          record.jobs[0].state = 'PENDING';
        })
      );
    }

    const result =
      method === 'hold'
        ? await service.hold(WORKSPACE, wait_id)
        : await service.register(WORKSPACE, body);

    expect(result).toMatchObject({
      ok: false,
      status: 500,
      error: 'bead_write_failed'
    });
    expect(store.list(WORKSPACE)[0]).toMatchObject({
      stage: 'detached',
      last_error: 'readback mismatch'
    });
  }
);

test('rejects a duplicate live bead with its existing wait identifier', async () => {
  const record = store.insert(WORKSPACE, input());

  const result = await service.register(WORKSPACE, input());

  expect(result).toEqual({
    ok: false,
    status: 409,
    error: 'wait_exists',
    wait_id: record.wait_id
  });
  expect(observer.observeRecord).not.toHaveBeenCalled();
});

test.each([
  { bead_id: '' },
  { worktree: 'relative' },
  { execution_sha: 'short' },
  { owner: { kind: 'worker' } },
  {
    owner: {
      kind: 'session',
      session_ref: 'ref',
      session_pid: 1,
      session_start: TIMESTAMP
    }
  },
  { jobs: null },
  { jobs: [null] },
  {
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: '-oProxyCommand=x',
        job_id: '1',
        submitted_at: TIMESTAMP,
        log_path: 'log',
        expected: ['out']
      }
    ]
  },
  {
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '1',
        submitted_at: TIMESTAMP,
        log_path: 'log',
        expected: []
      }
    ]
  },
  {
    jobs: [
      {
        adapter: 'process',
        pid: 1,
        submitted_at: TIMESTAMP,
        log_path: '/tmp/log',
        workdir: '/tmp'
      }
    ]
  }
])('rejects invalid registration fields %j', async (patch) => {
  const result = await service.register(WORKSPACE, { ...input(), ...patch });

  expect(result).toMatchObject({ ok: false, status: 400 });
  expect(store.list(WORKSPACE)).toEqual([]);
});

test('ignores client supplied stages and observations', async () => {
  const body = input();
  body.jobs[0].state = 'COMPLETED';
  body.jobs[0].terminal = {
    completed_at: TIMESTAMP,
    exit_code: 0,
    evidence: 'forged',
    expected_results: [],
    recovery_needed: false
  };

  const result = await service.register(WORKSPACE, {
    ...body,
    stage: 'resumed',
    budget: { turns_total: 10, turns_used: 0 }
  });

  expect(result).toMatchObject({
    decision: 'hold',
    budget: { turns_total: 3 },
    jobs: [{ state: 'UNKNOWN', terminal: null }]
  });
});

test.each([
  ['session', 'completing', null, 'fork', 200],
  ['worker', 'completing', null, 'fork', 409],
  ['worker', 'completing', 'failed', 'fork', 200],
  ['session', 'completing', 'pending', 'fork', 409],
  ['session', 'completing', 'pending', 'fresh', 409],
  ['session', 'completing', null, 'session', 200],
  ['session', 'completing', 'failed', 'session', 200],
  ['worker', 'completing', null, 'session', 409],
  ['worker', 'completing', 'failed', 'session', 409],
  ['session', 'hold', null, 'session', 409],
  ['worker', 'completing', 'failed', 'fresh', 200],
  ['worker', 'completing', null, 'fresh', 409],
  ['session', 'hold', null, 'fork', 409],
  ['session', 'completing', null, 'invalid', 400]
])(
  'checks resume for %s owner at %s with %s reservation in %s mode',
  async (kind, stage, reservation, mode, status) => {
    const body = input();
    if (kind === 'worker') {
      body.owner = { kind: 'worker', attempt_id: 'attempt-1' };
    }
    const record = store.insert(WORKSPACE, {
      ...body,
      stage: /** @type {import('./store.js').Stage} */ (stage),
      resume:
        reservation === null
          ? null
          : {
              mode: 'fork',
              attempt_id: reservation === 'failed' ? null : 'reserved',
              reserved_at: TIMESTAMP,
              launched_at: null,
              session_id: null,
              error: reservation === 'failed' ? 'no_transcript' : null
            }
    });

    const result = await service.resume(WORKSPACE, record.wait_id, mode);

    expect('status' in result ? result.status : 200).toBe(status);
    expect(resume).toHaveBeenCalledTimes(
      status === 200 || reservation === 'pending' ? 1 : 0
    );
    if (reservation === 'pending') {
      expect(resume).toHaveBeenCalledWith(WORKSPACE, record.wait_id, mode, {
        refused: 'resume_reserved'
      });
    }
    if (status === 200) {
      expect(resume).toHaveBeenCalledWith(WORKSPACE, record.wait_id, mode);
      expect(result).toEqual({ ok: true, attempt_id: 'attempt-resumed' });
    }
  }
);

test.each(['fork', 'fresh', 'session'])(
  'refuses %s while a session reservation is in progress',
  async (mode) => {
    const record = store.insert(WORKSPACE, {
      ...input(),
      stage: 'completing',
      resume: {
        mode: 'session',
        attempt_id: null,
        reserved_at: TIMESTAMP,
        launched_at: null,
        session_id: 'user-session',
        error: null
      }
    });

    const result = await service.resume(WORKSPACE, record.wait_id, mode);

    expect(result).toEqual({
      ok: false,
      status: 409,
      error: 'resume_reserved'
    });
    expect(resume).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE,
      record.wait_id,
      mode,
      { refused: 'resume_reserved' }
    );
  }
);

test('returns an unwired resume refusal', async () => {
  const record = store.insert(WORKSPACE, { ...input(), stage: 'completing' });
  const unwired = createExternalWaitService({ store, observer, bd });

  const result = await unwired.resume(WORKSPACE, record.wait_id, 'fork');

  expect(result).toEqual({ ok: false, status: 409, error: 'resume_unwired' });
});

test.each(['done', 'resumed', 'stopped'])(
  'rejects stopping a %s record',
  async (stage) => {
    const record = store.insert(WORKSPACE, {
      ...input(),
      stage: /** @type {import('./store.js').Stage} */ (stage)
    });

    const result = await service.stop(WORKSPACE, record.wait_id);

    expect(result).toMatchObject({ status: 409 });
    expect(bd.unsetExternalWait).not.toHaveBeenCalled();
  }
);

test.each(['done', 'resumed', 'stopped'])(
  'clears a lingering bead key when stopping a %s record',
  async (stage) => {
    const record = store.insert(WORKSPACE, {
      ...input(),
      stage: /** @type {import('./store.js').Stage} */ (stage)
    });
    const keyed = createExternalWaitService({
      store,
      observer,
      bd: { ...bd, readExternalWait: vi.fn(async () => record.wait_id) }
    });

    const result = await keyed.stop(WORKSPACE, record.wait_id);

    expect(result).toEqual({ ok: true, stage, bead_id: 'UI-test' });
    expect(bd.unsetExternalWait).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE,
      'UI-test'
    );
    expect(store.get(WORKSPACE, record.wait_id)?.stage).toBe(stage);
  }
);

test('stops observation and unsets the bead key', async () => {
  const record = store.insert(WORKSPACE, input());

  const result = await service.stop(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ stage: 'stopped' });
  expect(bd.unsetExternalWait).toHaveBeenCalledExactlyOnceWith(
    WORKSPACE,
    'UI-test'
  );
  expect(observer.observeRecord).not.toHaveBeenCalled();
});

test('lists a stopped record as pending while its key unset runs', async () => {
  const record = store.insert(WORKSPACE, input());
  /** @type {()=>void} */
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  bd.unsetExternalWait.mockImplementationOnce(async () => {
    await gate;
  });

  const stopping = service.stop(WORKSPACE, record.wait_id);
  const listed = service.listRecords(WORKSPACE);
  release();
  await stopping;

  expect(listed).toMatchObject([
    { wait_id: record.wait_id, stage: 'stopped', key_write_pending: true }
  ]);
});

test('clears the pending mark once the key unset settles', async () => {
  const record = store.insert(WORKSPACE, input());

  await service.stop(WORKSPACE, record.wait_id);

  expect(service.listRecords(WORKSPACE)).toMatchObject([
    { wait_id: record.wait_id, key_write_pending: false }
  ]);
});

test('clears the pending mark with the error when the key unset fails', async () => {
  const record = store.insert(WORKSPACE, input());
  bd.unsetExternalWait.mockRejectedValueOnce(new Error('readback failed'));

  await service.stop(WORKSPACE, record.wait_id);

  expect(service.listRecords(WORKSPACE)).toMatchObject([
    { key_write_pending: false, last_error: 'readback failed' }
  ]);
});

test('lists a detached record as pending while its key set runs', async () => {
  const record = store.insert(WORKSPACE, {
    ...input(),
    budget: { turns_total: 3, turns_used: 3 }
  });
  /** @type {()=>void} */
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  bd.setExternalWait.mockImplementationOnce(async () => {
    await gate;
  });

  const holding = service.hold(WORKSPACE, record.wait_id);
  const listed = service.listRecords(WORKSPACE);
  release();
  await holding;

  expect(listed).toMatchObject([
    { stage: 'detached', key_write_pending: true }
  ]);
});

test('keeps the record stopped when the unset readback fails', async () => {
  const record = store.insert(WORKSPACE, input());
  bd.unsetExternalWait.mockRejectedValueOnce(new Error('readback failed'));

  const result = await service.stop(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ status: 500, error: 'bead_write_failed' });
  expect(store.get(WORKSPACE, record.wait_id)).toMatchObject({
    stage: 'stopped',
    last_error: 'readback failed'
  });
});

test.each(/** @type {const} */ (['get', 'hold', 'check', 'stop', 'resume']))(
  'returns not found for an unknown %s record',
  async (method) => {
    const result = await service[method](WORKSPACE, 'w-000000000000', 'fork');

    expect(result).toMatchObject({ status: 404, error: 'not_found' });
  }
);

test('rejects checks after observation has stopped', async () => {
  const record = store.insert(WORKSPACE, { ...input(), stage: 'stopped' });

  const result = await service.check(WORKSPACE, record.wait_id);

  expect(result).toMatchObject({ status: 409 });
  expect(observer.observeRecord).not.toHaveBeenCalled();
});

test('rejects registering a takeover-only sjob_local job', async () => {
  const body = {
    ...input(),
    jobs: [
      {
        adapter: 'sjob_local',
        ssh_host: 'wallace',
        local_id: 'L003',
        pid: 4242,
        process_start: '',
        workdir: '/work',
        log_path: '/work/run.log',
        exitcode_path: '/work/L003.exitcode',
        submitted_at: TIMESTAMP,
        expected: ['/work/result'],
        cpus: 1,
        mem_gb: 1,
        takeover_from: { job_id: '1', at: TIMESTAMP, cancel_failed: false }
      }
    ]
  };

  const result = await service.register(WORKSPACE, body);

  expect(result).toEqual({ ok: false, status: 400, error: 'bad_request' });
  expect(store.list(WORKSPACE)).toEqual([]);
});

describe('takeover (UI-qbgj §3.4)', () => {
  const START = 'Tue Oct  6 17:00:00 2026';
  const LOCAL = {
    ok: true,
    state: 'done',
    slurm_job_id: '249043',
    local_id: 'L003',
    pid: 4242,
    process_start: START,
    host: 'wallace-node',
    workdir: '/work',
    log_path: '/home/u/.sjob/logs/run.log',
    exitcode_path: '/home/u/.sjob/local/L003.exitcode',
    cpus: 16,
    mem_gb: 64,
    slurm_overcommit: true,
    slurm_cancel_failed: false
  };
  const PENDING_OUTPUT =
    'PENDING\n__EWM_SQUEUE_RC__=0\nJobId=249043 JobState=PENDING\n__EWM_SCONTROL_RC__=0\n\n__EWM_LOG_RC__=1\n';
  const CAPACITY = {
    reason: 'Resources',
    est_start: null,
    partition: 'debug',
    ahead: { jobs: 39, cpus: 624 },
    slurm: {
      cpu_alloc: 112,
      cpu_total: 112,
      mem_alloc_mb: 1,
      mem_total_mb: 2
    },
    host: { name: 'wallace', cpus: 112, load1: 61, mem_available_mb: 923648 },
    observed_at: TIMESTAMP
  };

  /**
   * A detached record whose single slurm job is pending.
   *
   * @param {Partial<import('./store.js').SlurmJob>} [patch]
   * @returns {import('./store.js').WaitInput}
   */
  function pending(patch = {}) {
    return {
      ...input(),
      stage: 'detached',
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '249043',
          submitted_at: TIMESTAMP,
          log_path: '/logs/job.log',
          expected: ['/work/result'],
          state: 'PENDING',
          name: 'prostate__20261006_101500_ab12',
          capacity: CAPACITY,
          ...patch
        }
      ]
    };
  }

  /**
   * The generated remote program of one ssh argv.
   *
   * @param {string[]} argv
   * @returns {string}
   */
  function remote(argv) {
    return argv[6] || '';
  }

  /**
   * A service over the real observer, both sharing `run`.
   *
   * @param {import('./store.js').Run} run
   */
  function wired(run) {
    const real_observer = createExternalWaitObserver({
      store,
      listWorkspaces: () => [WORKSPACE],
      run,
      now: () => timestamp
    });
    return {
      observer: real_observer,
      service: createExternalWaitService({
        store,
        observer: real_observer,
        bd,
        run,
        now: () => timestamp
      })
    };
  }

  /**
   * @param {unknown} reply
   * @returns {import('./store.js').Run}
   */
  function replying(reply) {
    return vi.fn(async () => ({
      code: 0,
      stdout: `${JSON.stringify(reply)}\n`,
      stderr: ''
    }));
  }

  test('replaces the pending slurm job in place with the local run', async () => {
    const record = store.insert(WORKSPACE, pending());
    const { service: takeover_service } = wired(replying(LOCAL));
    timestamp += 1000;

    const result = await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });

    const at = new Date(timestamp).toISOString();
    expect(result).toEqual(store.get(WORKSPACE, record.wait_id));
    expect(store.get(WORKSPACE, record.wait_id)).toEqual({
      ...record,
      next_observation_at: at,
      jobs: [
        {
          adapter: 'sjob_local',
          ssh_host: 'wallace',
          local_id: 'L003',
          pid: 4242,
          process_start: START,
          workdir: '/work',
          log_path: '/home/u/.sjob/logs/run.log',
          exitcode_path: '/home/u/.sjob/local/L003.exitcode',
          submitted_at: at,
          expected: ['/work/result'],
          name: 'prostate__20261006_101500_ab12',
          cpus: 16,
          mem_gb: 64,
          takeover_from: { job_id: '249043', at, cancel_failed: false },
          state: 'UNKNOWN',
          observed_at: at,
          terminal: null
        }
      ]
    });
  });

  test('persists the pending marker before the takeover ssh', async () => {
    const record = store.insert(WORKSPACE, pending());
    /** @type {unknown[]} */
    const markers = [];
    const { service: takeover_service } = wired(async () => {
      const job = store.get(WORKSPACE, record.wait_id)?.jobs[0];
      markers.push(job?.adapter === 'slurm' ? job.takeover : null);
      return { code: 0, stdout: JSON.stringify(LOCAL), stderr: '' };
    });

    await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });

    expect(markers).toEqual([
      { state: 'pending', requested_at: TIMESTAMP, cpus: 16, mem_gb: 64 }
    ]);
  });

  test('sends the fixed sjob takeover command over batch-mode ssh', async () => {
    const record = store.insert(WORKSPACE, pending());
    const run = replying(LOCAL);
    const { service: takeover_service } = wired(run);

    await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });

    expect(run).toHaveBeenCalledExactlyOnceWith(
      [
        'ssh',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=10',
        'wallace',
        `sh -c '"$HOME/.local/bin/sjob" takeover '\\''249043'\\'' -c 16 -m 64 --json'`
      ],
      { timeout_ms: 60000 }
    );
  });

  test.each([
    ['started', undefined, true],
    ['done', true, true],
    ['done', false, false]
  ])(
    'records a %s takeover with slurm_cancel_failed %s as cancel_failed %s',
    async (state, slurm_cancel_failed, cancel_failed) => {
      const record = store.insert(WORKSPACE, pending());
      const { service: takeover_service } = wired(
        replying({ ...LOCAL, state, slurm_cancel_failed })
      );

      await takeover_service.takeover(WORKSPACE, record.wait_id, {
        cpus: 16,
        mem_gb: 64
      });

      expect(store.get(WORKSPACE, record.wait_id)?.jobs[0]).toMatchObject({
        adapter: 'sjob_local',
        takeover_from: { cancel_failed }
      });
    }
  );

  test('keeps the replacement over an observation already in flight', async () => {
    const record = store.insert(WORKSPACE, pending());
    /** @type {string[]} */
    const events = [];
    /** @type {(value: {code:number, stdout:string, stderr:string}) => void} */
    let finishObservation = () => {};
    const { observer: real_observer, service: takeover_service } = wired(
      async (argv) => {
        if (remote(argv).includes('"$HOME/.local/bin/sjob" takeover ')) {
          events.push('takeover ssh');
          return { code: 0, stdout: JSON.stringify(LOCAL), stderr: '' };
        }
        return new Promise((resolve) => {
          finishObservation = resolve;
        });
      }
    );

    const observation = real_observer.observeRecord(WORKSPACE, record.wait_id);
    void observation.then(() => events.push('observation settled'));
    const takeover = takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });
    await new Promise((resolve) => setImmediate(resolve));
    finishObservation({ code: 0, stdout: PENDING_OUTPUT, stderr: '' });
    await Promise.all([observation, takeover]);

    expect(events).toEqual(['observation settled', 'takeover ssh']);
    expect(store.get(WORKSPACE, record.wait_id)?.jobs).toEqual([
      expect.objectContaining({ adapter: 'sjob_local', local_id: 'L003' })
    ]);
  });

  test('removes the marker and changes nothing else on a refusal', async () => {
    const record = store.insert(WORKSPACE, pending());
    const { service: takeover_service } = wired(
      vi.fn(async () => ({
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          reason: 'insufficient_host_capacity',
          message: 'Requested CPU or memory exceeds host capacity'
        }),
        stderr: ''
      }))
    );

    const result = await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 200,
      mem_gb: 64
    });

    expect(result).toEqual({
      ok: false,
      status: 409,
      error: 'insufficient_host_capacity',
      message:
        '요청한 CPU·메모리가 서버의 실제 여유보다 커서 바로 실행하지 않았습니다'
    });
    expect(store.get(WORKSPACE, record.wait_id)).toEqual(record);
  });

  test('keeps the raw reason of an unknown refusal in its message', async () => {
    const record = store.insert(WORKSPACE, pending());
    const { service: takeover_service } = wired(
      replying({ ok: false, reason: 'future_reason', message: 'new rule' })
    );

    const result = await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });

    expect(result).toMatchObject({
      error: 'future_reason',
      message: '바로 실행이 거부되었습니다 · future_reason · new rule'
    });
  });

  test.each([
    ['an ssh failure', { code: 255, stdout: '', stderr: 'refused' }],
    ['unreadable output', { code: 0, stdout: 'not json\n', stderr: '' }],
    [
      'a malformed success',
      { code: 0, stdout: JSON.stringify({ ...LOCAL, pid: 1 }), stderr: '' }
    ],
    [
      'a busy refusal',
      {
        code: 1,
        stdout: JSON.stringify({ ok: false, reason: 'busy', message: 'held' }),
        stderr: ''
      }
    ]
  ])('leaves the marker unknown after %s', async (_label, reply) => {
    const record = store.insert(WORKSPACE, pending());
    const { service: takeover_service } = wired(vi.fn(async () => reply));

    const result = await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });

    expect(result).toMatchObject({ ok: false });
    expect(store.get(WORKSPACE, record.wait_id)?.jobs[0]).toMatchObject({
      adapter: 'slurm',
      takeover: {
        state: 'unknown',
        requested_at: TIMESTAMP,
        cpus: 16,
        mem_gb: 64
      }
    });
  });

  test('refuses a second request while the marker exists', async () => {
    const record = store.insert(
      WORKSPACE,
      pending({
        takeover: {
          state: 'unknown',
          requested_at: TIMESTAMP,
          cpus: 16,
          mem_gb: 64
        }
      })
    );
    const run = vi.fn();
    const { service: takeover_service } = wired(run);

    const result = await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });

    expect(result).toMatchObject({ ok: false, status: 409, error: 'busy' });
    expect(run).not.toHaveBeenCalled();
  });

  test('refuses a request while another takeover owns the record', async () => {
    const record = store.insert(WORKSPACE, pending());
    /** @type {(value: {code:number, stdout:string, stderr:string}) => void} */
    let finishTakeover = () => {};
    const { service: takeover_service } = wired(
      () =>
        new Promise((resolve) => {
          finishTakeover = resolve;
        })
    );

    const first = takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });
    await new Promise((resolve) => setImmediate(resolve));
    const second = await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });
    finishTakeover({ code: 0, stdout: JSON.stringify(LOCAL), stderr: '' });
    await first;

    expect(second).toMatchObject({ ok: false, status: 409, error: 'busy' });
  });

  test.each([
    ['a completing record', { ...pending(), stage: 'completing' }],
    ['a running job', pending({ state: 'RUNNING', capacity: undefined })],
    [
      'a job without a launch record',
      pending({
        capacity: { ...CAPACITY, takeover_blocker: 'no_launch_record' }
      })
    ],
    [
      'a workflow without a local profile',
      pending({
        capacity: {
          ...CAPACITY,
          takeover_blocker: 'workflow_local_profile_missing'
        }
      })
    ],
    [
      'two jobs',
      {
        ...pending(),
        jobs: [...pending().jobs, { ...pending().jobs[0], job_id: '249044' }]
      }
    ]
  ])('refuses %s', async (_label, record_input) => {
    const record = store.insert(
      WORKSPACE,
      /** @type {import('./store.js').WaitInput} */ (record_input)
    );
    const run = vi.fn();
    const { service: takeover_service } = wired(run);

    const result = await takeover_service.takeover(WORKSPACE, record.wait_id, {
      cpus: 16,
      mem_gb: 64
    });

    expect(result).toMatchObject({
      status: 409,
      error: 'takeover_not_allowed'
    });
    expect(run).not.toHaveBeenCalled();
  });

  test.each([
    { cpus: 0, mem_gb: 64 },
    { cpus: 1.5, mem_gb: 64 },
    { cpus: 16, mem_gb: '64' },
    { cpus: 16 }
  ])('rejects resources %j', async (request) => {
    const record = store.insert(WORKSPACE, pending());
    const run = vi.fn();
    const { service: takeover_service } = wired(run);

    const result = await takeover_service.takeover(
      WORKSPACE,
      record.wait_id,
      request
    );

    expect(result).toEqual({ ok: false, status: 400, error: 'bad_request' });
    expect(run).not.toHaveBeenCalled();
  });
});

// UI-9w5l §5 unverified premise: `wait_key_missing` offers `[관찰 중단]`
// (detached) and `[대기 해제]` (completing) as its resolving op, so stop must
// clear a running record whose Bead lost its key. The runtime unset reads the
// key back and accepts an already-absent key.
test.each(/** @type {const} */ (['detached', 'completing']))(
  'clears a keyless running record with stop at %s',
  async (stage) => {
    const record = store.insert(WORKSPACE, { ...input(), stage });
    bd.unsetExternalWait.mockImplementationOnce(async () => {});

    const result = await service.stop(WORKSPACE, record.wait_id);

    expect(result).toMatchObject({ wait_id: record.wait_id, stage: 'stopped' });
    expect(store.get(WORKSPACE, record.wait_id)).toMatchObject({
      stage: 'stopped',
      last_error: null
    });
  }
);
