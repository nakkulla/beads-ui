/**
 * Keyed Worker queue state: subscription snapshots establish sequencing, while
 * mutation replies overlay keys without resetting the subscription baseline.
 *
 * @typedef {import('../../server/worker/queue-store.js').Queue} Queue
 * @typedef {Object} CompletionStatus
 * @property {string} root_bead_id
 * @property {'gating'|'holding'|'merging'|'cleaning'|'waiting_metadata'|'reviewing'|'retrying'|'waiting_followup'|'paused'|'needs_human'|'completed'} phase
 * @property {'root'|null} subject_role
 * @property {string|null} subject_bead_id
 * @property {string|null} [head_sha]
 * @property {string|null} [base_sha]
 * @property {string|null} [merged_sha]
 * @property {string|null} active_attempt_id
 * @property {string|null} [failure_stage]
 * @property {string|null} [failure_reason]
 * @property {string|null} [evidence]
 * @property {string|null} [log_path]
 * @property {string|null} terminal_reason
 * @property {{ cause: string|null, reason: string|null, summary: string|null, operation_id: string|null, log_path: string|null, head_sha: string|null, at: number|null }|null} [hold] - Pre-merge hold evidence; absent on legacy snapshots.
 * @property {{ class: string, origin_reason: string|null, attempts: number, attempt_cap?: number, next_at: number|null, last_error: string|null }|null} [auto_resolution] - The
 * non-terminal automatic resolution the coordinator is running (UI-hk74 §4).
 * Absent on a snapshot from a server that predates it.
 * @property {{ stage: string, links: string[], head_sha: string|null, base_sha: string|null, operation_id?: string, at: number|null, deadline_at: number|null }|null} [followup_wait] - The
 * red-base wait record (UI-ty6k §4.3). The operation ID is present only while
 * the coordinator has recorded which base-only verification it is awaiting.
 * @property {true} [hold_wait_verifying] - A `holding` phase that is really a
 * hold-entered wait's base verify (UI-nqbx §4.4); absent otherwise.
 * @typedef {Object} ResolutionProjection
 * @property {string} attempt_id
 * @property {string} subject_bead_id
 * @property {number} deadline_at
 * @property {'waiting'|'yielded'|'ready'} state
 * @property {number|null} yielded_at
 * @property {number|null} settled_at
 * @typedef {Omit<Queue, 'completion_intents'|'merge_queue'> & { merge_queue: Array<{ bead_id: string, resolution_rounds: number, resolution?: ResolutionProjection|null, authority?: import('../../server/worker/queue-store.js').MergeAuthority|null, hold?: import('../../server/worker/queue-store.js').MergeHold|null, review_dispatch?: import('../../server/worker/queue-store.js').ReviewDispatchClaim|null }>, completion_status?: Record<string, CompletionStatus>, merge_direct?:boolean,manual_merge_continuation?: { schema_version: number }, execution_defaults?: { supported: boolean, schema_version: number|null, source_commit: string|null, digest: string|null, session: Record<string, any>|null, orchestration: Record<string, any>|null }, bead_scope?: Record<string, { scope: string[], artifacts: string[] }|null>, bead_plan_groups?: Record<string, import('../utils/plan-group.js').PlanGroup> } & Partial<import('../../server/placement/wire.js').PlacementWire>} WorkerQueueSnapshot
 */
import { createBeadTitleMemory } from './bead-title-memory.js';
import {
  applyPatch as applyKeyedPatch,
  assembleWorkerQueue,
  canonicalJson,
  splitWorkerQueue
} from './keyed-patch.js';

export function createWorkerQueueStore() {
  /** @type {import('./keyed-patch.js').KeyedMap} */
  let keyed = new Map();
  /** @type {number|null} */
  let last_seq = null;
  /** @type {WorkerQueueSnapshot|null} */
  let queue = null;
  let confirmed_at = 0;
  /** @type {{ queue: WorkerQueueSnapshot, at: number }|null} */
  let retained = null;
  let canonical = canonicalJson(queue);
  /** @type {Set<() => void>} */
  const listeners = new Set();
  // Omitted titles are filled from the last ones this repo carried (UI-uhfj,
  // `bead-title-memory.js`); the memory deliberately survives `clear()`.
  let known_titles = createBeadTitleMemory();

  function emit() {
    for (const fn of Array.from(listeners)) {
      try {
        fn();
      } catch {
        /* ignore listener errors */
      }
    }
  }

  /** @param {import('./keyed-patch.js').KeyedMap} next */
  function adopt(next) {
    const raw = /** @type {WorkerQueueSnapshot & { bead_titles?: unknown }} */ (
      assembleWorkerQueue(next).queue
    );
    const filled = known_titles.fill(next.get('root_dir'), raw.bead_titles);
    const assembled = filled ? { ...raw, bead_titles: filled } : raw;
    const next_canonical = canonicalJson(assembled);
    keyed = next;
    confirmed_at = Date.now();
    if (canonical !== next_canonical) {
      queue = assembled;
      canonical = next_canonical;
      emit();
    }
  }

  function suspend() {
    if (queue && last_seq !== null) {
      retained = { queue, at: confirmed_at };
    }
    keyed = new Map();
    last_seq = null;
    if (queue !== null) {
      queue = null;
      canonical = canonicalJson(queue);
      emit();
    }
  }

  return {
    suspend,
    retained: () => retained,
    get() {
      return queue;
    },
    /** @param {import('./keyed-patch.js').WorkerQueueBody & { seq?: number }} body */
    setSnapshot(body) {
      const next = splitWorkerQueue(body);
      retained = null;
      last_seq = body.seq ?? 1;
      adopt(next);
    },
    /**
     * @param {WorkerQueueSnapshot|null} q
     * @param {string} [root_dir] - Explicit request target; omitted for session requests.
     */
    set(q, root_dir) {
      if (retained || (root_dir && root_dir !== keyed.get('root_dir'))) {
        return;
      }
      if (q === null || q.revision < keyed.get('queue/revision')) {
        return;
      }
      const overlay = splitWorkerQueue({
        root_dir: keyed.get('root_dir') || '',
        queue: q
      });
      // Progress is ordered by subscription sequence, never by a mutation reply.
      if (last_seq !== null) {
        overlay.delete('queue/launch_feedback');
      }
      if (keyed.has('queue/attempt_summary')) {
        for (const key of overlay.keys()) {
          if (key.startsWith('attempts/') || key === 'queue/attempt_summary') {
            overlay.delete(key);
          }
        }
      }
      adopt(new Map([...keyed, ...overlay]));
    },
    /** @param {import('./keyed-patch.js').KeyedPatch & { seq: number }} patch */
    applyPatch(patch) {
      if (last_seq === null || patch.seq !== last_seq + 1) {
        suspend();
        return false;
      }
      const next = applyKeyedPatch(keyed, patch);
      last_seq = patch.seq;
      adopt(next);
      return true;
    },
    /** @param {boolean} [forget_titles] */
    clear(forget_titles = false) {
      if (forget_titles) {
        known_titles = createBeadTitleMemory();
      }
      const had_display = retained !== null || queue !== null;
      keyed = new Map();
      last_seq = null;
      retained = null;
      queue = null;
      canonical = canonicalJson(queue);
      if (had_display) {
        emit();
      }
    },
    /** @param {() => void} fn */
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
}
