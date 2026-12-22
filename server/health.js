import {
  bdHealthSnapshot,
  resolveBdWorkspaceIdentity
} from './bd-capability.js';
import { bdCommandStats, runBd, runBdJson } from './bd.js';
import { resolveWorkspaceDatabase } from './db.js';
import { MANUAL_MERGE_CONTINUATION } from './worker/queue-store.js';
import { recordMigrationPending } from './worker/record-retention.js';
import { getWorkerRuntime } from './worker/runtime.js';
import { workspaceSnapshotStats } from './workspace-snapshot-coordinator.js';
import { startPhase } from './ws/request-timing.js';

/**
 * @typedef {() => boolean | Promise<boolean>} HealthProbe
 */

/**
 * Cached result of the `bd --version` liveness check. The bd binary location is
 * process-stable, so probing it once and memoizing keeps `/healthz` cheap on
 * repeated readiness polls.
 *
 * @type {Promise<boolean> | null}
 */
let bd_probe_cache = null;

/**
 * Default bd liveness probe: resolves true when `bd --version` exits 0. Cached
 * for the process lifetime.
 *
 * @returns {Promise<boolean>}
 */
export function defaultBdProbe() {
  if (!bd_probe_cache) {
    bd_probe_cache = runBd(['--version'], { timeout_ms: 2000 })
      .then((r) => r.code === 0)
      .catch(() => false);
  }
  return bd_probe_cache;
}

/**
 * Reset the memoized bd probe result. Test-only hook.
 */
export function __resetBdProbeCacheForTest() {
  bd_probe_cache = null;
}

/**
 * Default database liveness probe: the cheapest reliable signal is whether the
 * default workspace database resolves and exists on disk (a filesystem stat via
 * {@link resolveWorkspaceDatabase}). No subprocess is spawned; central-dolt
 * workspaces resolve to their `.beads` metadata directory.
 *
 * @param {string} root_dir
 * @returns {boolean}
 */
export function defaultDbProbe(root_dir) {
  try {
    return resolveWorkspaceDatabase({ cwd: root_dir }).exists;
  } catch {
    return false;
  }
}

/**
 * @param {string} phase
 * @param {HealthProbe} fn
 * @returns {Promise<boolean>}
 */
async function runProbe(phase, fn) {
  const finish = startPhase(phase);
  try {
    const ok = !!(await fn());
    finish(ok ? 'ok' : 'error');
    return ok;
  } catch {
    finish('error');
    return false;
  }
}

/**
 * @typedef {{ auto_advance: boolean, running_count: number, auto_merge: boolean, manual_merge_continuation: { schema_version: number } }} WorkerStatus
 */

/**
 * Default worker-status probe: reads the shared Worker runtime (queue
 * auto_advance + live running count) for the workspace (spec §5.3).
 *
 * `breaker_tripped` is GONE rather than frozen at false (worker-phase2 §2): the
 * breaker no longer exists, and a permanently-false field would misreport a
 * concept the system dropped.
 *
 * @param {string} root_dir
 * @returns {WorkerStatus}
 */
export function defaultWorkerStatus(root_dir) {
  try {
    return getWorkerRuntime().status(root_dir);
  } catch {
    return {
      auto_advance: false,
      running_count: 0,
      auto_merge: false,
      manual_merge_continuation: MANUAL_MERGE_CONTINUATION
    };
  }
}

/**
 * Default record-layout probe (record-timeline-retention §8.3): false while a
 * workspace's one-time record migration is still outstanding.
 *
 * The migration REDUCES `queue.json` and moves the session originals under
 * `beads/`, so for its duration every durable record a client could ask for is
 * mid-move. Reporting ready there would invite exactly the reads the fixed
 * migration order exists to keep out.
 *
 * @param {string} root_dir
 * @returns {boolean}
 */
export function defaultRecordsProbe(root_dir) {
  try {
    return !recordMigrationPending(root_dir);
  } catch {
    // A probe that threw does not know whether the layout is current, and
    // "ready" is the one answer it must not invent: it would let exactly the
    // reads through that the migration window exists to hold back.
    return false;
  }
}

/**
 * Default bd capability probe: the dual-mode producer observation for the
 * workspace, using the real bd runner.
 *
 * @param {string} root_dir
 * @returns {Promise<{ ok: boolean, diagnostics: Record<string, unknown> }>}
 */
export async function defaultBdCapabilityProbe(root_dir) {
  const identity = resolveBdWorkspaceIdentity({ root_dir });
  return bdHealthSnapshot({
    primary_workspace: identity.ok ? identity.data : undefined,
    run_json: runBdJson,
    cwd: root_dir
  });
}

/**
 * Run readiness checks and compute overall health. `worker` reflects the live
 * Worker subsystem: auto_advance and the running session count.
 *
 * `checks.bd` stays a boolean and now answers a stronger question than "does
 * the binary run": a bd whose JSON this server cannot read is not a usable bd,
 * so an unhealthy protocol boundary turns it false and `/healthz` 503. The
 * typed detail is additive under `diagnostics.bd`.
 *
 * `checks.records` is the record-layout gate: a workspace whose one-time record
 * migration has not finished is NOT ready, because the files a client would
 * read are being moved out from under it.
 *
 * @param {{ root_dir?: string, bd_probe?: HealthProbe, db_probe?: HealthProbe, bd_capability_probe?: (root_dir: string) => Promise<{ ok: boolean, diagnostics: Record<string, unknown> }>, worker_status?: () => WorkerStatus, records_probe?: HealthProbe, runtime_identity?: () => any }} [options]
 * @returns {Promise<{ ok: boolean, checks: { bd: boolean, db: boolean, records: boolean, worker: WorkerStatus }, runtime: any|null, diagnostics: { bd: Record<string, unknown> } }>}
 */
export async function checkHealth(options = {}) {
  const root_dir = options.root_dir || process.cwd();
  const bd_probe = options.bd_probe || defaultBdProbe;
  const db_probe = options.db_probe || (() => defaultDbProbe(root_dir));
  const capability_probe =
    options.bd_capability_probe || defaultBdCapabilityProbe;

  const records_probe =
    options.records_probe || (() => defaultRecordsProbe(root_dir));

  const [bd_alive, db, capability, records] = await Promise.all([
    runProbe('bd', bd_probe),
    runProbe('db', db_probe),
    runCapabilityProbe(capability_probe, root_dir),
    runProbe('records', records_probe)
  ]);

  const finishWorker = startPhase('worker');
  /** @type {WorkerStatus} */
  let worker;
  try {
    worker = options.worker_status
      ? options.worker_status()
      : defaultWorkerStatus(root_dir);
    finishWorker();
  } catch (error) {
    finishWorker('error');
    throw error;
  }
  const bd = bd_alive && capability.ok;
  const checks = { bd, db, records, worker };
  let runtime = null;
  const finishRuntime = startPhase('runtime');
  try {
    runtime = options.runtime_identity ? options.runtime_identity() : null;
    finishRuntime();
  } catch {
    finishRuntime('error');
    runtime = null;
  }
  return {
    ok: bd && db && records,
    checks,
    runtime,
    diagnostics: {
      bd: {
        ...capability.diagnostics,
        activity: {
          commands: bdCommandStats(),
          snapshots: workspaceSnapshotStats()
        }
      }
    }
  };
}

/**
 * Run the capability probe, turning a thrown probe into an explicit red result
 * rather than an absent diagnostic.
 *
 * @param {(root_dir: string) => Promise<{ ok: boolean, diagnostics: Record<string, unknown> }>} probe
 * @param {string} root_dir
 */
async function runCapabilityProbe(probe, root_dir) {
  const finish = startPhase('capability');
  try {
    const result = await probe(root_dir);
    if (result && typeof result === 'object') {
      finish(result.ok ? 'ok' : 'error');
      return result;
    }
  } catch {
    // Fall through to the explicit red result below.
  }
  finish('error');
  return {
    ok: false,
    diagnostics: {
      version: null,
      producer_observations: null,
      producer_capabilities: [],
      consumer_supported_formats: [],
      workspace_probe: { ok: false },
      active_protocol_failures: { workspace_count: 0, families: [] },
      error: 'bd_capability_probe_failed'
    }
  };
}
