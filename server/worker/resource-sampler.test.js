import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { runShell } from '../bd.js';
import { commandCpu, forAttempt, startCommandMeter } from './command-cpu.js';
import { cpuStart } from './cpu-start.js';
import { hubAttemptDirectory } from './hub-attempt.js';
import { createResourceSampler } from './resource-sampler.js';
import { repoOperationLaunchMarkerPath } from './state-paths.js';
import { displayRun, folderIssue } from './verification-records.js';

test.each([
  [270000, 14.9, false],
  [299000, 14.9, false],
  [300000, 14.9, true],
  [300000, 15, false]
])(
  '5분 평균 여유가 15퍼센트 미만일 때만 바쁨으로 판정한다 (%i ms, %f)',
  (duration, idle, busy) => {
    cpuStart.sample(0, null);
    for (let t = 0; t < duration; t += 5000) {
      cpuStart.sample(t, idle);
    }

    cpuStart.sample(duration, idle);

    expect(cpuStart.busy(duration)).toBe(busy);
  }
);

test('15초 간격에서 연속 표본을 끊는다', () => {
  cpuStart.sample(0, null);
  for (let t = 0; t <= 300000; t += 5000) {
    cpuStart.sample(t, 1);
  }
  expect(cpuStart.busy(300000)).toBe(true);

  cpuStart.sample(315000, 1);

  expect(cpuStart.busy(315000)).toBe(false);
});

test('CPU 시작 대기 중에는 실행이 없어도 표본을 수집한다', async () => {
  const env = fixture();
  delete env.attempts.first;
  const wake = vi.fn();
  cpuStart.waiters.add(wake);
  try {
    const device = await env.tick([ps(101, 1, 1)]);

    expect(device?.at_ms).toBe(START + 5000);
  } finally {
    cpuStart.waiters.delete(wake);
  }
});

const START = Date.parse('Fri Dec 4 19:45:03 2026');
const SHA = 'a'.repeat(40);

test.each(['auto', 'fixed', 'observe'])(
  '직접 전환한 %s 정책을 읽는다',
  async (mode) => {
    const env = fixture();
    const policy = {
      version: 1,
      at_ms: START,
      mode,
      target: 10,
      limits: { dotfiles: 4, 'beads-ui': 6, 'hermes-ops': 2 },
      recommended: { dotfiles: 1, 'beads-ui': 0, 'hermes-ops': 1 },
      reason: 'owner',
      revision: {},
      comparison_id: null,
      streak: { cpu_delay: 0, critical_memory: 0, recovery: 0 },
      last: {
        instance_id: '305b840c-4674-4607-ab21-7f662aeaca05',
        seq: 293,
        at_ms: START - 2024
      }
    };
    const file = path.join(env.dir, 'policy.json');
    fs.writeFileSync(file, JSON.stringify(policy), { mode: 0o600 });

    const initial = await env.tick([ps(101, 1, 1)]);
    fs.writeFileSync(file, JSON.stringify({ ...policy, reason: 'sampling' }));
    const updated = await env.tick([ps(101, 1, 1)]);

    expect(initial).toMatchObject({
      mode,
      target: 10,
      recommended: 0,
      reason: 'owner'
    });
    expect(updated).toMatchObject({ mode, reason: 'sampling' });
  }
);
/** @type {string[]} */
const roots = [];
afterEach(() => {
  vi.unstubAllEnvs();
  roots.splice(0).forEach((root) => removeTempDir(root));
});

/**
 * @param {number} pid
 * @param {number} [pgid]
 */
function identity(pid, pgid = pid) {
  return { pid, pgid, started_at: START };
}

/**
 * @param {number} pid
 * @param {number} ppid
 * @param {number} seconds
 * @param {string} [name]
 * @param {number} [pgid]
 */
function ps(pid, ppid, seconds, name = 'private', pgid = pid) {
  return `${pid} ${ppid} ${pgid} Ss Fri Dec 4 19:45:03 2026 0:${seconds}.00 100 ${name}`;
}

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-resources-'));
  roots.push(home);
  vi.stubEnv('XDG_STATE_HOME', home);
  const root = path.join(home, 'beads-ui');
  const dir = path.join(
    home,
    '.local',
    'state',
    'verification-resources',
    'v1'
  );
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true, mode: 0o700 });
  /** @type {Record<string,any>} */
  const attempts = {
    first: {
      attempt_id: 'first',
      bead_id: 'UI-a',
      status: 'running',
      process_identity: identity(101)
    }
  };
  /** @type {Record<string,any>} */
  const repo_operations = {};
  let now = START;
  /** @type {string[]} */
  let rows = [];
  const readProcesses = vi.fn(async () => rows.join('\n'));
  /** @type {Record<number, {start:number, cpu:number, children:number}>} */
  const counters = {};
  const readCounters = vi.fn(async () => counters);
  const readVmStat = vi.fn(
    async () => `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Anonymous pages: 100.
File-backed pages: 500.
Pages wired down: 20.
Pages occupied by compressor: 4.`
  );
  /** @type {Map<number,string>} */
  const folders = new Map();
  const readFolders = vi.fn(async () => folders);
  const create = () =>
    createResourceSampler({
      readFolders,
      home,
      now: () => now,
      sources: () => new Map([[root, { attempts, repo_operations }]]),
      readProcesses,
      readCounters,
      readVmStat,
      cores: 8,
      bytes: 2 ** 35,
      memoryPressure: async () => null
    });
  let sampler = create();
  /** @param {string[]} next */
  async function tick(next) {
    rows = next;
    now += 5000;
    await sampler.tick();
    return sampler.get(root);
  }
  return {
    root,
    dir,
    attempts,
    repo_operations,
    sampler,
    restart() {
      sampler = create();
    },
    advance(/** @type {number} */ ms) {
      now += ms;
    },
    tick,
    folders,
    readFolders,
    readProcesses,
    counters,
    readCounters,
    readVmStat
  };
}

test('keeps a six-sample window only for the current server during a deploy wait', async () => {
  const { attempts, repo_operations, dir, tick, restart, advance } = fixture();
  attempts.first.status = 'done';
  repo_operations.deploy = {
    state: 'queued',
    kind: 'deploy',
    subjects: [{ bead_id: 'UI-a' }],
    resource_wait: {
      wait_started_ms: START,
      wait_deadline_ms: START + 120000,
      next_check_ms: START + 5000,
      wait_reason: 'critical_memory'
    }
  };
  const sample = [ps(101, 1, 1)];
  const read = () =>
    JSON.parse(fs.readFileSync(path.join(dir, 'pressure.json'), 'utf8'));

  for (let i = 0; i < 7; i++) {
    await tick(sample);
  }
  const before = read();
  restart();
  await tick(sample);
  const after = read();
  attempts.first.status = 'running';
  advance(7 * 86400000);
  await tick(sample);
  const archive = path.join(dir, 'machine-samples');
  const files = fs.readdirSync(archive);

  expect(before.history.map((/** @type {any} */ row) => row.seq)).toEqual([
    2, 3, 4, 5, 6, 7
  ]);
  expect(before).toMatchObject(before.history.at(-1));
  expect(after.instance_id).not.toBe(before.instance_id);
  expect(after.history).toHaveLength(1);
  expect(after.cpu_idle_pct).toBeNull();
  expect(files).toHaveLength(1);
  const file = path.join(archive, files[0]);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).samples).toHaveLength(1);
  expect(fs.readFileSync(file, 'utf8')).not.toMatch(/private|pid|UI-a/);
});

test.runIf(process.platform === 'darwin')(
  'measures a short Git command without mixing timing with output',
  async () => {
    const { root, tick } = fixture();
    fs.mkdirSync(root);
    const stop = await startCommandMeter();
    try {
      await tick([ps(301, 1, 0)]);
      const result = await forAttempt(root, 'UI-a', 'first', () =>
        runShell('git', ['hash-object', '--stdin'], {
          cwd: root,
          input: 'hello'
        })
      );
      const next = await tick([ps(301, 1, 0)]);

      expect(result).toEqual({
        code: 0,
        stdout: 'b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0\n',
        stderr: ''
      });
      expect(next?.rows['UI-a'].cpu).toBeGreaterThan(0);
    } finally {
      stop();
    }
  }
);

test('charges completed commands once and discards a replaced attempt', async () => {
  const { root, attempts, tick, counters } = fixture();
  attempts.second = {
    attempt_id: 'second',
    bead_id: 'UI-b',
    status: 'running'
  };
  counters[process.pid] = { start: 1, cpu: 1, children: 0 };
  const rows = [ps(process.pid, 1, 1)];
  await tick(rows);

  commandCpu.record(root, 'UI-a', 'first', 0.5);
  commandCpu.record(root, 'UI-b', 'second', 1);
  commandCpu.record(root, 'UI-a', 'obsolete', 4);
  commandCpu.record(root + '-other', 'UI-a', 'first', 3);
  commandCpu.record(null, null, null, 0.25);
  counters[process.pid] = { start: 1, cpu: 1, children: 2 };
  const next = await tick(rows);
  const later = await tick(rows);

  expect(next?.rows['UI-a'].cpu).toBe(0.1);
  expect(next?.rows['UI-b'].cpu).toBe(0.2);
  expect(next?.issues.cpu).toBeCloseTo(0.3);
  expect(next?.shared.cpu).toBe(0.05);
  expect(later?.issues.cpu).toBeNull();
});

test('adds CPU from a verification that starts and finishes between samples', async () => {
  const { tick, counters } = fixture();
  counters[101] = { start: 10, cpu: 1, children: 20 };
  await tick([ps(101, 1, 1)]);

  counters[101] = { start: 10, cpu: 2, children: 29 };
  const next = await tick([ps(101, 1, 2)]);

  expect(next?.rows['UI-a'].cpu).toBe(2);
});

test('subtracts the whole previously observed subtree when nested children exit', async () => {
  const { tick, counters } = fixture();
  counters[101] = { start: 10, cpu: 1, children: 2 };
  counters[102] = { start: 11, cpu: 4, children: 3 };
  counters[103] = { start: 12, cpu: 2, children: 0 };
  await tick([ps(101, 1, 1), ps(102, 101, 4), ps(103, 102, 2)]);

  counters[101] = { start: 10, cpu: 2, children: 15 };
  const next = await tick([ps(101, 1, 2)]);

  expect(next?.issues.cpu).toBe(1);
});

test('rejects a reused process number even inside the same ps start second', async () => {
  const { tick, counters } = fixture();
  counters[101] = { start: 10, cpu: 1, children: 0 };
  await tick([ps(101, 1, 1)]);

  counters[101] = { start: 20, cpu: 2, children: 3 };
  const next = await tick([ps(101, 1, 2)]);

  expect(next?.rows['UI-a'].cpu).toBeNull();
});

test('keeps reaped shared work out of the issue that launched it', async () => {
  const { tick, counters } = fixture();
  counters[101] = { start: 10, cpu: 1, children: 0 };
  counters[102] = { start: 11, cpu: 2, children: 0 };
  await tick([ps(101, 1, 1), ps(102, 101, 2, 'dolt')]);

  counters[101] = { start: 10, cpu: 2, children: 7 };
  const next = await tick([ps(101, 1, 2)]);

  expect(next?.issues.cpu).toBe(0.2);
});

test('keeps resident memory but reports unknown CPU across a failed counter read with no live delta', async () => {
  const { tick, counters, readCounters } = fixture();
  counters[101] = { start: 10, cpu: 1, children: 0 };
  const sample = [ps(101, 1, 1)];
  await tick(sample);
  readCounters.mockRejectedValueOnce(new Error('unavailable'));

  const failed = await tick(sample);
  counters[101] = { start: 10, cpu: 1, children: 8 };
  const recovered = await tick(sample);

  expect(failed?.rows['UI-a']).toMatchObject({ cpu: null, rss: 102400 });
  expect(recovered?.issues.cpu).toBeNull();
});

test('measures anonymous, wired and compressed physical pages independently of process RSS', async () => {
  const { tick, readVmStat } = fixture();
  const sample = [ps(101, 1, 1)];

  const measured = await tick(sample);
  readVmStat.mockResolvedValueOnce('Anonymous pages: 100.');
  const incomplete = await tick(sample);

  expect(measured?.memory_used).toBe(124 * 16384);
  expect(incomplete).toMatchObject({
    memory_used: null,
    issues: { rss: 102400 }
  });
});

test('avoids charging a dying child twice when it disappears between ps and the counter read', async () => {
  const { tick, counters } = fixture();
  counters[101] = { start: 10, cpu: 1, children: 0 };
  counters[102] = { start: 11, cpu: 4, children: 0 };
  await tick([ps(101, 1, 1), ps(102, 101, 4)]);

  counters[101] = { start: 10, cpu: 2, children: 6 };
  delete counters[102];
  const next = await tick([ps(101, 1, 2), ps(102, 101, 6)]);

  expect(next?.issues.cpu).toBeCloseTo(0.6);
});

test('defers the live baseline of a zombie until its parent actually reaps it', async () => {
  const { tick, counters } = fixture();
  counters[101] = { start: 10, cpu: 1, children: 0 };
  counters[102] = { start: 11, cpu: 8, children: 3 };
  await tick([ps(101, 1, 1), ps(102, 101, 8)]);

  counters[101] = { start: 10, cpu: 2, children: 4 };
  delete counters[102];
  const waiting = await tick([
    ps(101, 1, 2),
    ps(102, 101, 0).replace(' Ss ', ' Z ')
  ]);
  counters[101] = { start: 10, cpu: 3, children: 18 };
  const reaped = await tick([ps(101, 1, 3)]);

  expect(waiting?.issues).toEqual({ cpu: 1, rss: 102400 });
  expect(reaped?.issues.cpu).toBeCloseTo(0.8);
});

test('counts each descendant under its nearest verified owner across groups, keeping Dolt separate', async () => {
  const { root, attempts, tick } = fixture();
  attempts.second = {
    attempt_id: 'second',
    bead_id: 'UI-b',
    status: 'running',
    transport: 'hub',
    interactive: { pane_id: 'pane' }
  };
  const dir = hubAttemptDirectory(root, 'second');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'owner.json'),
    JSON.stringify({
      attempt_id: 'second',
      bead_id: 'UI-b',
      mux: 'herdr',
      pane_id: 'pane',
      bootstrap_pid: 104,
      pane_group: 103,
      bootstrap_started_at: START
    })
  );
  attempts.extra = {
    attempt_id: 'extra',
    bead_id: 'UI-a',
    status: 'running',
    process_identity: identity(106)
  };
  /** @param {number} elapsed */
  const sample = (elapsed) => [
    ps(101, 1, elapsed),
    ps(102, 101, elapsed),
    ps(103, 102, elapsed, 'dolt'),
    ps(104, 102, elapsed, 'private', 103),
    ps(105, 104, elapsed),
    ps(106, 1, elapsed)
  ];

  const first = await tick(sample(1));
  const next = await tick(sample(6));

  expect(first?.rows['UI-a'].cpu).toBeNull();
  expect(next).toMatchObject({
    cores: 8,
    bytes: 2 ** 35,
    issues: { cpu: 5 },
    shared: { cpu: 1 },
    rows: { 'UI-a': { cpu: 3, rss: 307200 }, 'UI-b': { cpu: 2, rss: 204800 } }
  });
  expect(JSON.stringify(next)).not.toMatch(
    /private|pane|\bpid\b|beads-ui|attempt_id/
  );
});

test('rejects a reused pid and conflicting roots, truncates history, and clears ended attempts', async () => {
  const { tick, attempts } = fixture();
  const sample = [ps(101, 1, 1)];
  for (let i = 0; i < 15; i++) {
    await tick(sample);
  }

  const recent = await tick(sample);
  const reused = await tick([sample[0].replace('19:45:03', '19:45:04')]);
  attempts.conflict = {
    ...attempts.first,
    bead_id: 'UI-b',
    attempt_id: 'conflict'
  };
  const conflicting = await tick(sample);
  attempts.first.status = attempts.conflict.status = 'done';
  const ended = await tick([]);

  expect(recent?.rows['UI-a'].history).toHaveLength(13);
  expect(reused?.rows['UI-a']).toMatchObject({ cpu: null, rss: null });
  expect(conflicting?.rows['UI-a'].rss).toBeNull();
  expect(ended?.rows['UI-a']).toBeUndefined();
});

test('keeps queue reads independent of overlapping or failed samples and skips idle polling', async () => {
  const { attempts, tick, readProcesses, sampler } = fixture();
  const sample = [ps(101, 1, 0)];
  await tick(sample);
  readProcesses.mockRejectedValueOnce(new Error('ps unavailable'));

  const delayed = tick(sample);
  await sampler.tick();
  await delayed;
  const stale = sampler.get('elsewhere');
  const recovered = await tick(sample);
  attempts.first.status = 'done';
  await tick([]);

  expect(stale?.at_ms).toBe(START + 5000);
  expect(stale?.rows).toEqual({});
  expect(recovered?.rows['UI-a'].cpu).toBeNull();
  expect(readProcesses).toHaveBeenCalledTimes(3);
});

test('distinguishes unavailable run records from a verified idle queue', async () => {
  const { dir, tick } = fixture();
  const rows = [ps(101, 1, 1)];
  const empty = await tick(rows);
  fs.chmodSync(path.join(dir, 'runs'), 0o755);

  const missing = await tick(rows);

  expect(empty?.verification_runs).toEqual([]);
  expect(empty?.granted).toBe(0);
  expect(missing?.verification_runs).toBeUndefined();
  expect(missing?.granted).toBeNull();
});

test('projects the seat history and missing diagnostics of another active repository', async () => {
  const { dir, tick } = fixture();
  const key = createHash('sha256').update('new-repo\none').digest('hex');
  const fields = {
    workspace: 'new-repo',
    origin: 'issue',
    effective_scope: 'short',
    pending: 5,
    running: 2,
    initial_granted: 1,
    current_granted: 2,
    peak_granted: 3,
    issue_granted: 4,
    diagnostic_gap: true
  };
  fs.writeFileSync(
    path.join(dir, 'runs', key + '.json'),
    JSON.stringify({
      version: 1,
      at_ms: START + 5000,
      run_id: 'one',
      bead_id: 'NEW-123',
      attempt_id: null,
      kind: 'test',
      requested: 6,
      granted: 2,
      state: 'running',
      since_ms: START,
      reason: null,
      next_check_ms: null,
      ...fields
    }),
    { mode: 0o600 }
  );

  const device = await tick([ps(101, 1, 1)]);

  expect(device?.verification_runs).toMatchObject([fields]);
  expect(device?.rows['UI-a']?.verification).toBeUndefined();
});

test('projects live runs once across repositories and links only the verified attempt', async () => {
  const { dir, tick, attempts, sampler, root } = fixture();
  const rows = [
    { workspace: 'beads-ui', run_id: 'private-run', granted: 2, pgid: 102 },
    { workspace: 'dotfiles', run_id: 'foreign', granted: null },
    { workspace: 'beads-ui', run_id: 'old', at_ms: START - 10000 },
    {
      workspace: 'beads-ui',
      run_id: 'other',
      attempt_id: 'wrong',
      granted: 0,
      state: 'waiting',
      reason: 'repo_limit'
    }
  ];
  for (const row of rows) {
    const key = createHash('sha256')
      .update(row.workspace + '\n' + row.run_id)
      .digest('hex');
    fs.writeFileSync(
      path.join(dir, 'runs', key + '.json'),
      JSON.stringify({
        version: 1,
        at_ms: START,
        since_ms: START,
        kind: 'test',
        bead_id: 'UI-a',
        attempt_id: 'first',
        requested: 6,
        granted: 1,
        state: 'running',
        reason: null,
        next_check_ms: null,
        ...row
      }),
      { mode: 0o600 }
    );
  }

  const device = await tick([ps(101, 1, 1), ps(102, 101, 0)]);
  attempts.first.status = 'done';

  expect(device?.verification_runs).toHaveLength(3);
  expect(device?.granted).toBeNull();
  expect(device?.rows['UI-a'].verification).toMatchObject({
    requested: 6,
    granted: 2
  });
  expect(device?.rows['UI-a'].run_indexes).toEqual([
    device?.verification_runs?.findIndex((run) => run.granted === 2)
  ]);
  expect(sampler.get(root)?.rows['UI-a']).toBeUndefined();
  expect(JSON.stringify(device)).not.toMatch(
    /private-run|foreign|wrong|pgid|attempt_id/
  );
});

test.each([
  ['beads-ui', '/r/.worktrees/UI-8w5m', 'UI-8w5m'],
  ['beads-ui', '/r/.worktrees/UI-z23a3-spec-repair/app', 'UI-z23a3'],
  [
    'beads-ui',
    '/r/.worktrees/.review/ui-ldxq-implementation-review-1',
    'UI-ldxq'
  ],
  [
    'beads-ui',
    '/r/.worktrees/.verify/verify-UI-f17c-postmerge-eee3b74',
    'UI-f17c'
  ],
  ['dotfiles', '/r/.worktrees/dotfiles-3j7gm', 'dotfiles-3j7gm'],
  ['beads-ui', '/r/.worktrees/hermes-verification-issue-label', undefined],
  ['beads-ui', '/r/.worktrees/.repo-ops-deploy', undefined],
  ['beads-ui', '/r/beads-ui', undefined]
])('names the issue of a %s folder %s', (workspace, folder, id) => {
  expect(folderIssue(workspace, folder)?.id).toBe(id);
});

test('names direct runs for display without linking usage or slots', async () => {
  const { dir, tick, folders, readFolders } = fixture();
  const rows = [
    { run_id: 'recorded', bead_id: 'UI-rec1', since_ms: START },
    { run_id: 'worktree', pgid: 201, since_ms: START + 1 },
    { run_id: 'main', pgid: 202, since_ms: START + 2 },
    { run_id: 'gone', pgid: 203, since_ms: START + 3 },
    { run_id: 'several', attempt_id: 'op', pgid: 204, since_ms: START + 4 }
  ];
  for (const row of rows) {
    const key = createHash('sha256')
      .update('beads-ui\n' + row.run_id)
      .digest('hex');
    fs.writeFileSync(
      path.join(dir, 'runs', key + '.json'),
      JSON.stringify({
        version: 1,
        at_ms: START + 5000,
        workspace: 'beads-ui',
        kind: 'test',
        bead_id: null,
        attempt_id: null,
        requested: 15,
        granted: 5,
        state: 'running',
        reason: null,
        next_check_ms: null,
        ...row
      }),
      { mode: 0o600 }
    );
  }
  folders.set(201, '/r/.worktrees/UI-8w5m');
  folders.set(202, '/r/beads-ui');
  const sample = [201, 202, 204].map((pid) => ps(pid, 1, 0));

  const device = await tick(sample);
  await tick(sample);

  expect(device?.verification_runs?.map((run) => run.issue)).toEqual([
    { id: 'UI-rec1', source: 'record' },
    { id: 'UI-8w5m', source: 'folder' },
    null,
    undefined,
    undefined
  ]);
  expect(device?.rows['UI-8w5m']).toBeUndefined();
  expect(device?.rows['UI-rec1']).toBeUndefined();
  expect(JSON.stringify(device)).not.toContain('.worktrees');
  expect(readFolders).toHaveBeenCalledTimes(1);
});

test('shows the end of a wait for a seat only while the check waits', () => {
  const facts = {
    seat_deadline_ms: START + 1000,
    seat_resubmits_used: 1,
    seat_resubmitted_ms: START,
    promoted_ms: START
  };
  const run = /** @type {import('./verification-records.js').Run} */ ({
    workspace: 'dotfiles',
    run_id: 'run',
    bead_id: null,
    attempt_id: null,
    kind: 'test',
    state: 'waiting',
    reason: 'capacity',
    at_ms: START,
    since_ms: START,
    next_check_ms: null,
    requested: 1,
    granted: 0,
    ...facts
  });

  const shown = [
    run,
    { ...run, state: /** @type {const} */ ('running') },
    { ...run, seat_deadline_ms: /** @type {any} */ ('soon') }
  ].map((row) => displayRun(row));

  expect(shown[0]).toMatchObject(facts);
  expect(Object.keys(shown[1])).not.toContain('seat_deadline_ms');
  expect(Object.keys(shown[2])).not.toContain('seat_deadline_ms');
});

test('binds a private waiting record to a live matching launch and writes numeric pressure only', async () => {
  const { dir, root, repo_operations, tick, sampler } = fixture();
  repo_operations.verify = {
    kind: 'verify',
    state: 'running',
    attempt_id: 'op-1',
    subjects: [{ bead_id: 'UI-q' }],
    target_sha: SHA,
    process_identity: identity(107)
  };
  const marker = repoOperationLaunchMarkerPath(root, 'verify', 'op-1');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(
    marker,
    JSON.stringify({
      ...identity(107),
      target_sha: SHA,
      script_identity: identity(108)
    })
  );
  const run = {
    version: 1,
    at_ms: START + 5000,
    kind: 'test',
    workspace: 'beads-ui',
    run_id: 'op-1/test',
    bead_id: 'UI-q',
    attempt_id: 'op-1',
    target_sha: SHA,
    requested: 6,
    granted: 0,
    state: 'waiting',
    reason: 'capacity',
    since_ms: START + 1000,
    next_check_ms: START + 6000,
    extra: 'secret'
  };
  const filename = path.join(
    dir,
    'runs',
    createHash('sha256').update('beads-ui\nop-1/test').digest('hex') + '.json'
  );
  fs.writeFileSync(filename, JSON.stringify(run), { mode: 0o600 });
  const sample = [ps(107, 1, 0), ps(108, 107, 0)];

  const observed = await tick(sample);
  const pressure = JSON.parse(
    fs.readFileSync(path.join(dir, 'pressure.json'), 'utf8')
  );
  const fields = {
    wait_kind: 'resource_wait',
    wait_started_ms: run.since_ms,
    wait_deadline_ms: run.since_ms + 120000,
    wait_reason: 'cpu_delay',
    next_check_ms: START + 15000
  };
  fs.writeFileSync(
    filename,
    JSON.stringify({ ...run, at_ms: START + 10000, ...fields })
  );
  const waiting = await tick(sample);
  repo_operations.verify.attempt_id = 'different';
  const replaced = sampler.get(root);
  repo_operations.verify.attempt_id = 'op-1';
  fs.writeFileSync(
    filename,
    JSON.stringify({ ...run, target_sha: 'b'.repeat(40) })
  );
  const mismatched = await tick(sample);
  fs.chmodSync(filename, 0o644);
  fs.writeFileSync(filename, JSON.stringify(run));
  const public_file = await tick(sample);

  expect(observed?.rows['UI-q'].verification).toMatchObject({
    state: 'waiting',
    reason: 'capacity',
    requested: 6,
    granted: 0
  });
  expect(JSON.stringify(observed)).not.toContain('secret');
  expect(waiting?.rows['UI-q'].verification).toMatchObject(fields);
  expect(replaced?.rows['UI-q']).toBeUndefined();
  expect(pressure).toMatchObject({
    version: 1,
    cores: 8,
    seq: 1,
    at_ms: START + 5000,
    memory_pressure: null
  });
  expect(mismatched?.rows['UI-q']?.verification).toBeUndefined();
  expect(public_file?.rows['UI-q']?.verification).toBeUndefined();
});
