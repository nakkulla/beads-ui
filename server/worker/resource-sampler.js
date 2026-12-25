/**
 * Measurements and private host diagnostics only. No queue writes or bd reads.
 *
 * @import { WorkerResources, MachineResources, IssueResource, ResourceUsage } from '../../types/worker-resources.js'
 * @import { Run, PressurePoint } from './verification-records.js'
 * @typedef {{start:number,cpu:number,children:number}} Counters
 * @typedef {{pid:number,ppid:number,pgid:number,started_at:number,cpu:number,rss:number,dolt:boolean,counters?:Counters|null}} Sample
 * @typedef {{pid:number,pgid:number,started_at:number}} Identity
 * @typedef {{attempts:Record<string,any>,repo_operations:Record<string,any>,manual_deploy_requests?:{resource_wait?:import('../../types/worker-resources.js').ResourceWait, execution_id:string|null, failure?:string}[]}} Source
 * @typedef {{root:string,bead_id:string,ids:string[],run_indexes:number[]}} Subject
 * @typedef {{sample:Sample,owner:string|null}} OwnedSample
 * @typedef {{at_ms:number,records:Map<number,OwnedSample>}} Frame
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { commandCpu } from './command-cpu.js';
import { cpuStart } from './cpu-start.js';
import { hubAttemptDirectory } from './hub-attempt.js';
import { repoOperationLaunchMarkerPath } from './state-paths.js';
import { checkBinding, checksForDisplay } from './verification-display.js';
import {
  archivePressure,
  createRunIssues,
  displayRun,
  readHistorySummary,
  readVerificationRecords,
  workspaceName,
  writePressure
} from './verification-records.js';

const exec = promisify(execFile);
const INTERVAL = 5000;
const SHARED = 'shared';

/**
 * @param {Map<number,Sample>} table
 * @returns {Promise<Record<number,Counters>>}
 */
async function readCounters(table) {
  // Read parents first so a child cannot be both live and already reaped
  // in the same batch, even when PID allocation has wrapped.
  /** @type {Set<number>} */
  const seen = new Set();
  /** @type {string[]} */
  const pids = [];
  for (const sample of table.values()) {
    /** @type {string[]} */
    const chain = [];
    /** @type {Sample|undefined} */
    let cursor = sample;
    while (cursor && !seen.has(cursor.pid)) {
      seen.add(cursor.pid);
      chain.push(String(cursor.pid));
      cursor = table.get(cursor.ppid);
    }
    pids.push(...chain.reverse());
  }
  const { stdout } = await exec(
    'python3',
    ['-I', path.join(import.meta.dirname, 'macos-resources.py'), ...pids],
    { timeout: 1500, maxBuffer: 8 * 1024 * 1024 }
  );
  const result = JSON.parse(stdout);
  for (const [pid, sample] of table) {
    const entry = result[pid];
    if (
      !entry ||
      entry.started_at !== sample.started_at ||
      entry.ppid !== sample.ppid ||
      entry.pgid !== sample.pgid
    ) {
      delete result[pid];
    }
  }
  return result;
}

async function readProcesses() {
  const { stdout } = await exec(
    '/bin/ps',
    ['-axo', 'pid=,ppid=,pgid=,stat=,lstart=,time=,rss=,ucomm='],
    {
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024
    }
  );
  return stdout;
}

async function readVmStat() {
  if (process.platform !== 'darwin') {
    return '';
  }
  const { stdout } = await exec('/usr/bin/vm_stat', [], {
    timeout: 1000,
    env: { ...process.env, LC_ALL: 'C' }
  });
  return stdout;
}

/** @param {string} output */
function memoryUsed(output) {
  const size = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  const pages =
    Number(/^Anonymous pages:\s+(\d+)\.$/m.exec(output)?.[1]) +
    Number(/^Pages wired down:\s+(\d+)\.$/m.exec(output)?.[1]) +
    Number(/^Pages occupied by compressor:\s+(\d+)\.$/m.exec(output)?.[1]);
  return size > 0 && Number.isSafeInteger(size * pages) ? size * pages : null;
}

async function memoryPressure() {
  if (process.platform !== 'darwin') {
    return null;
  }
  const { stdout } = await exec(
    '/usr/sbin/sysctl',
    ['-n', 'kern.memorystatus_vm_pressure_level'],
    { timeout: 1000 }
  );
  /** @type {Record<number,MachineResources['memory_pressure']>} */
  const levels = { 1: 'normal', 2: 'warning', 4: 'critical' };
  return levels[Number(stdout.trim())] ?? null;
}

/** @param {string} output */
function processes(output) {
  /** @type {Map<number,Sample>} */
  const result = new Map();
  /** @type {Map<number,Sample>} */
  const zombies = new Map();
  for (const line of output.split('\n')) {
    const m =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+(\d+)\s+(.*)$/.exec(
        line
      );
    if (!m) {
      continue;
    }
    const started_at = Date.parse(m[5]);
    const cpu =
      Number(m[6] || 0) * 86400 +
      Number(m[7] || 0) * 3600 +
      Number(m[8]) * 60 +
      Number(m[9]);
    const pid = Number(m[1]);
    if (Number.isFinite(started_at) && Number.isFinite(cpu)) {
      const rows = m[4].startsWith('Z') ? zombies : result;
      rows.set(pid, {
        pid,
        ppid: Number(m[2]),
        pgid: Number(m[3]),
        started_at,
        cpu,
        rss: Number(m[10]) * 1024,
        dolt: m[11].trim() === 'dolt'
      });
    }
  }
  if (!result.size) {
    throw new Error('process sample unavailable');
  }
  return { table: result, zombies };
}

/** @param {string} file */
async function witness(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {Map<number,Sample>} table
 * @param {Identity|null} identity
 */
function matches(table, identity) {
  if (!identity || identity.pid < 2 || identity.pgid < 2) {
    return false;
  }
  const entry = table.get(identity.pid);
  return (
    !!entry &&
    entry.pgid === identity.pgid &&
    entry.started_at === identity.started_at
  );
}

/**
 * Resolve owners only after the process snapshot, using the corresponding
 * live queue records. A conflicting root is a barrier even for its children.
 *
 * @param {Map<string,Source>} sources
 * @param {Map<number,Sample>} table
 * @param {Run[]} runs
 */
async function ownership(sources, table, runs) {
  /** @type {Map<number,string|null>} */
  const roots = new Map();
  /** @type {Map<string,Subject>} */
  const subjects = new Map();
  /** @type {Map<string,string>} */
  const owner_keys = new Map();

  /**
   * @param {string} root
   * @param {string} bead_id
   * @param {string} id
   */
  function register(root, bead_id, id) {
    if (!bead_id || bead_id === 'manual') {
      return SHARED;
    }
    const key = JSON.stringify([root, bead_id]);
    const subject = subjects.get(key) || {
      root,
      bead_id,
      run_indexes: /** @type {number[]} */ ([]),
      ids: /** @type {string[]} */ ([])
    };
    subject.ids.push(id);
    subjects.set(key, subject);
    const owner = JSON.stringify([key, id]);
    owner_keys.set(owner, key);
    return owner;
  }
  /**
   * @param {number} pid
   * @param {string|null} owner
   */
  function claim(pid, owner) {
    roots.set(pid, roots.has(pid) && roots.get(pid) !== owner ? null : owner);
  }
  /** @type {Promise<void>[]} */
  const lookups = [];
  for (const [root, source] of sources) {
    for (const [id, a] of Object.entries(source.attempts)) {
      if (a.status !== 'running' || a.attempt_id !== id) {
        continue;
      }
      const owner = register(root, a.bead_id, id);
      if (a.transport === 'hub') {
        lookups.push(
          (async () => {
            const hub = await witness(
              path.join(hubAttemptDirectory(root, id), 'owner.json')
            );
            if (
              hub?.attempt_id === id &&
              hub.bead_id === a.bead_id &&
              hub.mux === 'herdr' &&
              hub.pane_id &&
              hub.pane_id === a.interactive?.pane_id &&
              matches(table, {
                pid: hub.bootstrap_pid,
                pgid: hub.pane_group,
                started_at: hub.bootstrap_started_at
              })
            ) {
              claim(hub.bootstrap_pid, owner);
            }
          })()
        );
      } else if (
        matches(table, a.process_identity) &&
        a.process_identity.pid === a.process_identity.pgid
      ) {
        claim(a.process_identity.pid, owner);
      }
    }
    for (const [id, op] of Object.entries(source.repo_operations)) {
      if (
        op.state !== 'running' ||
        !op.attempt_id ||
        !op.target_sha ||
        !['verify', 'deploy'].includes(op.kind)
      ) {
        continue;
      }
      const bead = op.subjects.length === 1 ? op.subjects[0].bead_id : null;
      const owner = register(root, bead, op.attempt_id);
      lookups.push(
        (async () => {
          const launch = await witness(
            repoOperationLaunchMarkerPath(root, id, op.attempt_id)
          );
          const leader = op.process_identity;
          if (
            !leader ||
            !launch ||
            launch.target_sha !== op.target_sha ||
            leader.pid !== launch.pid ||
            leader.pgid !== launch.pgid ||
            launch.pgid !== launch.pid ||
            !Number.isFinite(launch.started_at) ||
            Math.abs(leader.started_at - launch.started_at) > 2000 ||
            !matches(table, leader)
          ) {
            return;
          }
          const script = launch.script_identity;
          if (
            script &&
            (!matches(table, script) ||
              table.get(script.pid)?.ppid !== leader.pid)
          ) {
            return;
          }
          const prefix =
            op.attempt_id + (op.retry?.outcome === 'consumed' ? '/retry' : '');
          const confirmed = runs.filter(
            (run) =>
              run.workspace === workspaceName(op.repo_id ?? root) &&
              run.bead_id === (bead === 'manual' ? null : bead) &&
              run.attempt_id === op.attempt_id &&
              run.target_sha === op.target_sha &&
              run.since_ms >= launch.started_at &&
              (run.run_id === prefix ||
                run.run_id === prefix + '/' + run.kind ||
                (run.workspace === 'dotfiles' &&
                  run.run_id.startsWith(prefix + '/bd-release'))) &&
              (run.state === 'waiting' ||
                !run.pgid ||
                groupBelongsTo(table, run.pgid, script?.pid || leader.pid))
          );
          const run = confirmed.length === 1 ? confirmed[0] : null;
          const subject = subjects.get(owner_keys.get(owner) || '');
          if (subject) {
            for (const match of confirmed) {
              subject.run_indexes.push(runs.indexOf(match));
            }
          }
          // A waiting verification has no work of its own yet. The wrapper is
          // server overhead, not a zero-valued usage measurement for the issue.
          claim(leader.pid, run?.state === 'waiting' ? SHARED : owner);
        })()
      );
    }
  }
  await Promise.all(lookups);
  for (const owner of new Set(roots.values())) {
    const key = owner && owner_keys.get(owner);
    const subject = key && subjects.get(key);
    if (!subject) {
      continue;
    }
    const { root, bead_id, run_indexes } = subject;
    for (const [index, run] of runs.entries()) {
      const attempt =
        run.attempt_id && sources.get(root)?.attempts[run.attempt_id];
      if (
        !attempt ||
        attempt.status !== 'running' ||
        attempt.bead_id !== bead_id ||
        owner !== JSON.stringify([key, run.attempt_id]) ||
        run.workspace !== path.basename(root) ||
        run.bead_id !== bead_id
      ) {
        continue;
      }
      const leader = run.pgid && table.get(run.pgid);
      if (
        run.state === 'waiting' ||
        (leader &&
          leader.pgid === run.pgid &&
          leader.started_at >= run.since_ms - 1000 &&
          leader.started_at <= run.at_ms &&
          ancestor(leader, table, roots) === owner)
      ) {
        run_indexes.push(index);
      }
    }
  }
  // A standalone verification has no Worker owner. Only a newly started
  // matching group leader may contribute to the machine's shared estimate.
  for (const run of runs) {
    if (run.state !== 'running' || !run.pgid) {
      continue;
    }
    const sample = table.get(run.pgid);
    if (
      sample?.pgid === run.pgid &&
      sample.started_at >= run.since_ms - 1000 &&
      sample.started_at <= run.at_ms &&
      !ancestor(sample, table, roots)
    ) {
      claim(run.pgid, SHARED);
    }
  }
  return { roots, subjects, owner_keys };
}

/**
 * A lease alone cannot make a reused or unrelated process group an issue's.
 *
 * @param {Map<number,Sample>} table
 * @param {number} pgid
 * @param {number} parent
 */
function groupBelongsTo(table, pgid, parent) {
  const leader = table.get(pgid);
  return (
    !!leader &&
    leader.pgid === pgid &&
    ancestor(leader, table, new Map([[parent, 'subject']])) === 'subject'
  );
}

/**
 * @param {Sample} row
 * @param {Map<number,Sample>} table
 * @param {Map<number,string|null>} roots
 */
function ancestor(row, table, roots) {
  /** @type {Sample|undefined} */
  let cursor = row;
  for (let depth = 0; cursor && depth <= table.size; depth++) {
    if (cursor.dolt) {
      return SHARED;
    }
    if (cursor.pid === process.pid) {
      return depth === 0 ? SHARED : null;
    }
    if (roots.has(cursor.pid)) {
      return roots.get(cursor.pid);
    }
    const parent = table.get(cursor.ppid);
    if (
      !parent ||
      parent.started_at > cursor.started_at ||
      parent.pid === cursor.pid
    ) {
      break;
    }
    cursor = parent;
  }
  return null;
}

/** @returns {ResourceUsage} */
function emptyUsage() {
  return { cpu: null, rss: null };
}

/**
 * @param {ResourceUsage} total
 * @param {ResourceUsage} usage
 */
function add(total, usage) {
  if (usage.rss !== null) {
    total.rss = (total.rss ?? 0) + usage.rss;
  }
  if (usage.cpu !== null) {
    total.cpu = (total.cpu ?? 0) + usage.cpu;
  }
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  const cpus = os.cpus();
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((a, b) => a + b, 0);
  }
  return { idle, total, cores: cpus.length };
}

/**
 * @param {Sample} old
 * @param {Sample} current
 */
function sameProcess(old, current) {
  return (
    old.started_at === current.started_at &&
    old.pgid === current.pgid &&
    (!old.counters ||
      !current.counters ||
      old.counters.start === current.counters.start)
  );
}

/**
 * A parent's reaped time includes the entire lifetime of each exited child,
 * including its own reaped children. Debit every vanished node once, at the
 * first surviving parent, stopping at children still sampled independently.
 *
 * @param {Frame|null} previous
 * @param {Map<number,Sample>} table
 * @param {Map<number,Sample>} zombies
 * @param {Frame['records']} next
 */
function exitedBaselines(previous, table, zombies, next) {
  /** @type {Map<number,number|null>} */
  const totals = new Map();
  if (!previous) {
    return totals;
  }
  const { records } = previous;
  for (const { sample, owner } of records.values()) {
    const live = table.get(sample.pid);
    // A child seen by ps can already be in its parent's reaped counter.
    // Keep its live ps delta, but discard that parent's ambiguous increment.
    if (live && live.counters !== null && sameProcess(sample, live)) {
      continue;
    }
    let cursor = sample;
    for (let depth = 0; depth < records.size; depth++) {
      // ps reports zero time for zombies. Carry the last live subtree
      // until wait() transfers its lifetime to the surviving parent.
      const zombie = zombies.get(cursor.pid);
      if (
        zombie &&
        sameProcess(cursor, zombie) &&
        zombie.ppid === cursor.ppid
      ) {
        if (!live) {
          next.set(sample.pid, { sample, owner });
        }
        break;
      }
      const parent = records.get(cursor.ppid);
      if (!parent || parent.sample.pid === cursor.pid) {
        break;
      }
      const { pid } = parent.sample;
      const survivor = table.get(pid);
      if (survivor && sameProcess(parent.sample, survivor)) {
        const prior = sample.counters;
        const total = totals.get(pid);
        if (
          !prior ||
          !owner ||
          owner !== parent.owner ||
          total === null ||
          live
        ) {
          totals.set(pid, null);
        } else {
          totals.set(pid, (total ?? 0) + prior.cpu + prior.children);
        }
        break;
      }
      cursor = parent.sample;
    }
  }
  return totals;
}

/**
 * @param {Sample} old
 * @param {Sample} sample
 * @param {number|null} baseline
 */
function cpuSeconds(old, sample, baseline = 0) {
  const prior = old.counters;
  const current = sample.counters;
  if (!current || !prior) {
    const live = sample.cpu - old.cpu;
    return live === 0 && (current === null || prior === null) ? null : live;
  }
  const own = current.cpu - prior.cpu;
  const reaped = current.children - prior.children;
  if (own < 0) {
    return null;
  }
  if (baseline === null || reaped < baseline || sample.pid === process.pid) {
    return own || null;
  }
  return own + (reaped - baseline);
}

/**
 * @param {{sources:()=>Map<string,Source>,home?:string,now?:()=>number,cores?:number,bytes?:number,readProcesses?:()=>Promise<string>,readCounters?:typeof readCounters,readVmStat?:typeof readVmStat,readFolders?:(pids:number[])=>Promise<Map<number,string>>,memoryPressure?:()=>Promise<MachineResources['memory_pressure']>,publish?:()=>void,write_pressure?:boolean}} options
 */
export function createResourceSampler(options) {
  const now = options.now || Date.now;
  const home = options.home || os.homedir();
  const instance_id = randomUUID();
  const runIssues = createRunIssues(options.readFolders);
  cpuStart.sample(now(), null);
  const delay = monitorEventLoopDelay({ resolution: 10 });
  /** @type {PressurePoint[]} */
  const window = [];
  /** @type {MachineResources['history_summary']} */
  let history_summary;
  let history_at = -Infinity;
  let history_revision = -1;
  let reading = false;
  let seq = 0;
  let busy = false;
  let last = -Infinity;
  /** @type {MachineResources|undefined} */
  let machine;
  /** @type {Map<string,Record<string,IssueResource>>} */
  let by_root = new Map();
  /** @type {Map<string,string>} */
  let generations = new Map();
  /** @type {Frame|null} */
  let previous = null;
  /** @type {ReturnType<typeof cpuTimes>|null} */
  let times = null;

  // Keep the potentially large execution scan off the five-second sampling path.
  /** @param {string} base */
  async function refreshHistory(base) {
    if (reading || now() - history_at < 30000) {
      return;
    }
    reading = true;
    try {
      const dir = await lstat(path.join(base, 'executions')).catch((error) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        return null;
      });
      if (!dir) {
        if (history_summary) {
          history_summary = undefined;
          history_revision = -1;
          options.publish?.();
        }
        return;
      }
      if (dir.mtimeMs === history_revision && now() - history_at < 300000) {
        return;
      }
      history_at = now();
      const summary = await readHistorySummary(home);
      history_revision = dir.mtimeMs;
      history_summary = summary;
      options.publish?.();
    } catch {
      history_at = now();
      history_summary = { warnings: 1, days: [] };
      options.publish?.();
    } finally {
      reading = false;
    }
  }

  /**
   * @param {string} root
   * @returns {WorkerResources|undefined}
   */
  function get(root) {
    if (!machine) {
      if (
        !history_summary ||
        (!history_summary.days.length && !history_summary.warnings)
      ) {
        return undefined;
      }
      return {
        idle: true,
        history_summary,
        at_ms: history_at,
        cores: 0,
        bytes: 0,
        idle_pct: null,
        memory_used: null,
        memory_pressure: null,
        issues: emptyUsage(),
        shared: emptyUsage(),
        granted: null,
        target: null,
        recommended: null,
        reason: null,
        mode: 'observe',
        rows: {}
      };
    }
    const summary = history_summary ? { ...machine, history_summary } : machine;
    const rows = by_root.get(root);
    if (!rows) {
      return { ...summary, rows: {} };
    }
    // An attempt can be replaced between samples, including while ps runs.
    // A subscription must never replay its history on a successor's card.
    /** @type {Source|undefined} */
    let source;
    try {
      source = options.sources().get(root);
    } catch {
      return { ...summary, rows: {} };
    }
    const cutoff = now() - 60000;
    /** @type {Record<string,IssueResource>} */
    const visible = Object.create(null);
    if (source) {
      const active = [
        ...Object.values(source.attempts).filter((a) => a.status === 'running'),
        ...Object.values(source.repo_operations).filter(
          (op) =>
            op.state === 'running' &&
            ['verify', 'deploy'].includes(op.kind) &&
            op.subjects.length === 1
        )
      ];
      for (const [bead_id, row] of Object.entries(rows)) {
        const generation = active
          .filter(
            (item) => (item.bead_id || item.subjects?.[0]?.bead_id) === bead_id
          )
          .map((item) => item.attempt_id)
          .sort();
        if (
          generations.get(JSON.stringify([root, bead_id])) ===
          JSON.stringify(generation)
        ) {
          visible[bead_id] = {
            ...row,
            history: row.history.filter((point) => point.at_ms >= cutoff)
          };
        }
      }
    }
    return { ...summary, rows: visible };
  }

  async function tick() {
    const start = now();
    if (busy || start - last < INTERVAL) {
      return;
    }
    busy = true;
    last = start;
    try {
      const { base, policy, runs, available } = await readVerificationRecords(
        home,
        start
      );
      if (base) {
        void refreshHistory(base);
      }
      const sources = options.sources();
      const active =
        cpuStart.waiters.size > 0 ||
        [...sources.keys()].some(
          (root) => checksForDisplay(root, start)?.size
        ) ||
        runs.length > 0 ||
        [...sources.values()].some(
          (source) =>
            Object.values(source.attempts).some(
              (a) => a.status === 'running'
            ) ||
            Object.values(source.repo_operations).some(
              (op) =>
                op.state === 'running' ||
                (op.kind === 'deploy' &&
                  !op.superseded_by &&
                  ['queued', 'retry_pending'].includes(op.state) &&
                  op.resource_wait?.wait_deadline_ms > start)
            ) ||
            source.manual_deploy_requests?.some(
              (row) =>
                !row.execution_id &&
                !row.failure &&
                row.resource_wait &&
                row.resource_wait.wait_deadline_ms > start
            )
        );
      if (!active) {
        cpuStart.sample(start, null);
        commandCpu.drain();
        delay.disable();
        delay.reset();
        window.length = 0;
        previous = times = null;
        by_root.clear();
        generations.clear();
        if (machine) {
          machine = undefined;
          options.publish?.();
        }
        return;
      }
      delay.enable();
      const [output, memory_pressure, memory_used] = await Promise.all([
        (options.readProcesses || readProcesses)(),
        (options.memoryPressure || memoryPressure)().catch(() => null),
        (options.readVmStat || readVmStat)()
          .then(memoryUsed)
          .catch(() => null)
      ]);
      const { table, zombies } = processes(output);
      const { roots, subjects, owner_keys } = await ownership(
        sources,
        table,
        runs
      );
      /** @type {Map<number,OwnedSample>} */
      const records = new Map();
      /** @type {Map<number,Sample>} */
      const owned = new Map();
      for (const sample of table.values()) {
        const owner = ancestor(sample, table, roots) ?? null;
        records.set(sample.pid, { sample, owner });
        if (owner) {
          owned.set(sample.pid, sample);
        }
      }
      const collect =
        options.readCounters ||
        (process.platform === 'darwin' ? readCounters : null);
      if (collect && owned.size) {
        const counters = await collect(owned).catch(() => null);
        for (const sample of owned.values()) {
          sample.counters = counters?.[sample.pid] ?? null;
        }
      }
      const at_ms = now();
      const current = cpuTimes();
      const cores = options.cores || current.cores;
      const idle_pct =
        times && times.cores === current.cores && current.total > times.total
          ? Math.max(
              0,
              Math.min(
                100,
                ((current.idle - times.idle) * 100) /
                  (current.total - times.total)
              )
            )
          : null;
      times = current;
      cpuStart.sample(at_ms, idle_pct);
      const loop_delay_ms = delay.count ? delay.percentile(95) / 1e6 : null;
      delay.reset();
      const elapsed = previous ? at_ms - previous.at_ms : 0;
      const shared = emptyUsage();
      const issues = emptyUsage();
      /** @type {Map<string,ResourceUsage>} */
      const totals = new Map();
      // Server reaped time is excluded in cpuSeconds. Only direct command
      // completions contribute here, never an estimate from PID membership.
      const commands = commandCpu.drain();
      if (elapsed > 0 && elapsed < 15000) {
        for (const [owner, seconds] of commands) {
          const usage = { cpu: (seconds * 1000) / elapsed, rss: null };
          if (owner === SHARED) {
            add(shared, usage);
            continue;
          }
          const key = owner_keys.get(owner);
          if (key) {
            const total = totals.get(key) || emptyUsage();
            add(total, usage);
            totals.set(key, total);
            add(issues, usage);
          }
        }
      }
      const baselines = exitedBaselines(previous, table, zombies, records);
      for (const { sample, owner } of records.values()) {
        if (!owner || !table.has(sample.pid)) {
          continue;
        }
        const key = owner_keys.get(owner) || SHARED;
        const before = previous?.records.get(sample.pid);
        const stable =
          before &&
          before.owner === owner &&
          sameProcess(before.sample, sample) &&
          elapsed > 0 &&
          elapsed < 15000 &&
          sample.cpu >= before.sample.cpu;
        const seconds = stable
          ? cpuSeconds(before.sample, sample, baselines.get(sample.pid))
          : null;
        const usage = {
          rss: sample.rss,
          cpu: seconds !== null ? (seconds * 1000) / elapsed : null
        };
        if (key === SHARED) {
          add(shared, usage);
          continue;
        }
        const total = totals.get(key) || emptyUsage();
        add(total, usage);
        totals.set(key, total);
        add(issues, usage);
      }
      /** @type {typeof by_root} */
      const next = new Map();
      /** @type {typeof generations} */
      const ids = new Map();
      const run_issues = base ? await runIssues(base, runs, table, now()) : [];
      const verification_runs = runs.map((run, index) =>
        displayRun(run, run_issues[index])
      );
      for (const [key, subject] of subjects) {
        const { root, bead_id } = subject;
        const run_indexes = [...new Set(subject.run_indexes)];
        const rows = next.get(root) || Object.create(null);
        const generation = JSON.stringify(subject.ids.sort());
        ids.set(key, generation);
        const old =
          generations.get(key) === generation
            ? by_root.get(root)?.[bead_id]
            : null;
        const usage = totals.get(key) || emptyUsage();
        const history = (old?.history || []).filter(
          (point) => at_ms - point.at_ms <= 60000
        );
        history.push({ at_ms, cpu: usage.cpu });
        rows[bead_id] = {
          ...usage,
          valid: usage.rss !== null || usage.cpu !== null,
          history: history.slice(-13),
          ...(run_indexes.length ? { run_indexes } : {}),
          ...(run_indexes.length === 1
            ? { verification: verification_runs[run_indexes[0]] }
            : {})
        };
        next.set(root, rows);
      }
      for (const [root, source] of sources) {
        for (const [id, queue_check] of checksForDisplay(root, at_ms) || []) {
          const binding = checkBinding(queue_check);
          const attempt = binding && source.attempts[binding.attempt_id];
          if (
            binding &&
            (attempt?.status !== 'running' ||
              attempt.attempt_id !== binding.attempt_id ||
              attempt.bead_id !== id)
          ) {
            continue;
          }
          const index = binding?.run_id
            ? runs.findIndex(
                (run) =>
                  run.workspace === path.basename(root) &&
                  run.run_id === binding.run_id &&
                  run.attempt_id === binding.source_attempt &&
                  run.bead_id === binding.source_bead &&
                  run.kind === queue_check.kind &&
                  run.state === queue_check.phase
              )
            : -1;
          const rows = next.get(root) || Object.create(null);
          if (!rows[id]) {
            ids.set(JSON.stringify([root, id]), JSON.stringify([]));
          }
          rows[id] = {
            ...(rows[id] || { ...emptyUsage(), valid: false, history: [] }),
            queue_check:
              index < 0 ? queue_check : { ...queue_check, run_index: index },
            ...(index >= 0 ? { verification: verification_runs[index] } : {})
          };
          next.set(root, rows);
        }
      }
      previous = { at_ms, records };
      by_root = next;
      generations = ids;
      const running = runs.filter((run) => run.state === 'running');
      const granted =
        available && !running.some((run) => run.granted === null)
          ? running.reduce((sum, run) => sum + (run.granted || 0), 0)
          : null;
      machine = {
        at_ms,
        cores,
        bytes: options.bytes || os.totalmem(),
        memory_used,
        memory_pressure,
        idle_pct,
        issues,
        shared,
        granted,
        ...(available ? { verification_runs } : {}),
        ...policy
      };
      if (base && options.write_pressure !== false) {
        const point = {
          instance_id,
          seq: ++seq,
          at_ms,
          cpu_idle_pct: idle_pct,
          loop_delay_ms,
          memory_pressure
        };
        window.push(point);
        if (window.length > 6) {
          window.shift();
        }
        const writes = await Promise.allSettled([
          writePressure(base, { version: 1, cores, ...point, history: window }),
          archivePressure(base, point)
        ]);
        if (writes.some((result) => result.status === 'rejected')) {
          console.warn(
            'verification-resources: pressure diagnostics unavailable'
          );
        }
      }
      options.publish?.();
    } catch {
      cpuStart.sample(start, null);
      // Keep the last timestamp for stale indication, never interpolate a gap.
      window.length = 0;
      previous = times = null;
      delay.reset();
    } finally {
      busy = false;
    }
  }

  function start() {
    void tick();
    const timer = setInterval(() => {
      void tick();
    }, INTERVAL);
    timer.unref();
    return () => {
      clearInterval(timer);
      cpuStart.sample(now(), null);
      delay.disable();
    };
  }
  return { tick, get, start };
}
