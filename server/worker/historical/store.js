import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { canonicalJson } from '../../../app/data/keyed-patch.js';
import { codexSessionsRootFor } from '../codex-children/reader.js';

/**
 * @import { HistoricalInput, HistoricalRollout } from './rollout.js'
 * @typedef {Record<string, any>} Observation
 * @typedef {{ id_key: string, key: string, bead_id: string|undefined, input: HistoricalInput }} HistoricalRow
 * @typedef {{ row: HistoricalRow, scopes: Set<object>, value: Observation|null, refresh_at: number|null, thread_failed: boolean, job?: Job }} Entry
 * @typedef {{ entries: Map<string, Entry>, scopes: Map<object, Set<string>>, waiting: Set<Job>, refresh: NodeJS.Timeout|null, notification: NodeJS.Timeout|null, dirty: Map<Entry, Observation|null>, onChange: (() => void)|null }} Workspace
 * @typedef {{ workspace: Workspace, entry: Entry, explicit: boolean, promise: Promise<Observation|null>, resolve: (value: Observation|null) => void }} Job
 * @typedef {{ result: HistoricalRollout|null, body_reads: number, head_reads: number }} ThreadReply
 * @typedef {{ maxEntries?: number, maxBytes?: number, refreshMs?: number, createThread?: () => Worker }} HistoricalOptions
 */

const QUEUE_SCOPE = {};
const UPDATE_INTERVAL = 100;

/** @param {HistoricalOptions & { sessionsRootFor?: (attempt: any) => string, historicalTtlMs?: number }} [options] */
export function createHistoricalObservationStore(options = {}) {
  const max_entries = options.maxEntries ?? 256;
  const max_bytes = options.maxBytes ?? 16 * 1024 * 1024;
  const paused_ttl = options.historicalTtlMs ?? 60_000;
  const sessionsRootFor = options.sessionsRootFor ?? codexSessionsRootFor;
  const createThread =
    options.createThread ??
    (() =>
      new Worker(new URL('./thread.js', import.meta.url), { execArgv: [] }));
  /** @type {Map<string, Workspace>} */
  const workspaces = new Map();
  /** @type {Set<Workspace>} */
  const ready = new Set();
  /** @type {Map<string, { key: string, sessions_root: string, result: HistoricalRollout, bytes: number }>} */
  const cache = new Map();
  /** @type {Worker|null} */
  let worker = null;
  /** @type {Job|null} */
  let active = null;
  let bytes = 0;
  let evictions = 0;
  let body_reads = 0;
  let head_reads = 0;

  /** @param {string} key */
  function forget(key) {
    const previous = cache.get(key);
    if (previous && cache.delete(key)) {
      bytes -= previous.bytes;
    }
  }

  /**
   * @param {HistoricalRow} row
   * @param {HistoricalRollout} result
   */
  function retain(row, result) {
    const { id_key, key, input } = row;
    forget(id_key);
    const size = Buffer.byteLength(JSON.stringify([id_key, key, result]));
    if (size > max_bytes || max_entries < 1) {
      return;
    }
    for (const oldest of cache.keys()) {
      if (cache.size < max_entries && bytes + size <= max_bytes) {
        break;
      }
      forget(oldest);
      evictions += 1;
    }
    cache.set(id_key, {
      key,
      sessions_root: input.sessions_root,
      result,
      bytes: size
    });
    bytes += size;
  }

  /** @param {string} root */
  function workspaceFor(root) {
    let workspace = workspaces.get(root);
    if (!workspace) {
      workspace = {
        entries: new Map(),
        scopes: new Map(),
        waiting: new Set(),
        refresh: null,
        notification: null,
        dirty: new Map(),
        onChange: null
      };
      workspaces.set(root, workspace);
    }
    return workspace;
  }

  /**
   * @param {string} root
   * @param {any} attempt
   */
  function rowFor(root, attempt) {
    if (
      attempt?.runner !== 'codex' ||
      attempt.status === 'running' ||
      typeof attempt.session_id !== 'string' ||
      !attempt.session_id ||
      typeof attempt.attempt_id !== 'string'
    ) {
      return null;
    }
    const sessions_root = path.resolve(sessionsRootFor(attempt));
    const fields = {
      attempt_id: attempt.attempt_id,
      session_id: attempt.session_id,
      status: attempt.status,
      started_at: attempt.started_at,
      finished_at: attempt.finished_at,
      usage: attempt.usage,
      usage_segments: attempt.usage_segments,
      codex_children: attempt.codex_children
    };
    return {
      id_key: `${root}\0${fields.attempt_id}`,
      key: canonicalJson([sessions_root, fields]) ?? '',
      bead_id: attempt.bead_id,
      input: { sessions_root, attempt: fields }
    };
  }

  /**
   * @param {Workspace} workspace
   * @param {HistoricalRow} row
   */
  function entryFor(workspace, row) {
    const id = row.input.attempt.attempt_id;
    let entry = workspace.entries.get(id);
    if (!entry) {
      entry = {
        row,
        scopes: new Set(),
        value: null,
        refresh_at: null,
        thread_failed: false
      };
      workspace.entries.set(id, entry);
    }
    return entry;
  }

  /**
   * @param {Workspace} workspace
   * @param {Entry} entry
   * @param {Observation|null} previous
   */
  function notify(workspace, entry, previous) {
    if (!workspace.dirty.has(entry)) {
      workspace.dirty.set(entry, previous);
    }
    if (workspace.notification !== null || workspace.scopes.size === 0) {
      return;
    }
    workspace.notification = setTimeout(() => {
      workspace.notification = null;
      const changed = [...workspace.dirty].some(
        ([entry, previous]) =>
          entry.scopes.size > 0 &&
          displayedValue(entry, previous) !== displayedValue(entry, entry.value)
      );
      workspace.dirty.clear();
      if (changed) {
        workspace.onChange?.();
      }
    }, UPDATE_INTERVAL);
    workspace.notification.unref();
  }

  /**
   * @param {Entry} entry
   * @param {Observation|null} value
   */
  function displayedValue(entry, value) {
    const saved = entry.row.input.attempt;
    return canonicalJson({
      usage: value?.usage ?? saved.usage ?? null,
      usage_segments: value?.usage_segments ?? saved.usage_segments ?? [],
      codex_children: value?.codex_children ?? saved.codex_children ?? [],
      ...(entry.scopes.size > Number(entry.scopes.has(QUEUE_SCOPE))
        ? { model_observations: value?.model_observations ?? [] }
        : {})
    });
  }

  /**
   * @param {Job} job
   * @param {HistoricalRollout|null} result
   * @param {boolean} [thread_failed]
   */
  function settle(job, result, thread_failed = false) {
    const { entry, workspace } = job;
    if (entry.job !== job) {
      return;
    }
    delete entry.job;
    const { id_key, input } = entry.row;
    if (result && Number.isFinite(input.attempt.finished_at)) {
      retain(entry.row, result);
    } else {
      forget(id_key);
    }
    const value = result?.value ?? null;
    entry.thread_failed = thread_failed;
    entry.refresh_at =
      Date.now() +
      (Number.isFinite(input.attempt.finished_at) ? 0 : paused_ttl);
    if (entry.scopes.size > 0) {
      const previous = entry.value;
      entry.value = value;
      if (displayedValue(entry, previous) !== displayedValue(entry, value)) {
        notify(workspace, entry, previous);
      }
    } else {
      workspace.entries.delete(input.attempt.attempt_id);
      discardIdleWorkspace(workspace);
    }
    job.resolve(value);
  }

  /** @param {Workspace} workspace */
  function discardIdleWorkspace(workspace) {
    if (workspace.scopes.size === 0 && workspace.entries.size === 0) {
      for (const [root, held] of workspaces) {
        if (workspace === held) {
          workspaces.delete(root);
          break;
        }
      }
    }
  }

  /** @param {Worker|null} thread */
  function fail(thread) {
    if (worker !== thread) {
      return;
    }
    worker = null;
    void thread?.terminate();
    if (active) {
      settle(active, null, true);
      active = null;
    }
    for (const workspace of ready) {
      for (const job of workspace.waiting) {
        settle(job, null, true);
      }
      workspace.waiting.clear();
    }
    ready.clear();
  }

  function pump() {
    if (active || ready.size === 0) {
      if (!active) {
        worker?.unref();
      }
      return;
    }
    const workspace = ready.values().next().value;
    const job = workspace?.waiting.values().next().value;
    if (!workspace || !job) {
      return;
    }
    ready.delete(workspace);
    workspace.waiting.delete(job);
    if (workspace.waiting.size > 0) {
      ready.add(workspace);
    }
    active = job;
    try {
      if (!worker) {
        const thread = createThread();
        worker = thread;
        thread.on('message', (/** @type {ThreadReply} */ reply) => {
          if (worker !== thread || !active) {
            return;
          }
          body_reads += reply.body_reads;
          head_reads += reply.head_reads;
          const completed = active;
          active = null;
          settle(completed, reply.result);
          if (completed.workspace.waiting.size > 0) {
            ready.delete(completed.workspace);
            ready.add(completed.workspace);
          }
          pump();
        });
        thread.on('error', () => fail(thread));
        thread.on('messageerror', () => fail(thread));
        thread.on('exit', () => fail(thread));
      }
      worker.ref();
      const { key, id_key, input } = job.entry.row;
      const previous = cache.get(id_key);
      worker.postMessage({
        ...input,
        cached: previous?.key === key ? previous.result : undefined,
        candidate_headers:
          previous?.sessions_root === input.sessions_root &&
          previous.key !== key
            ? previous.result.evidence.candidates
            : undefined
      });
    } catch {
      fail(worker);
    }
  }

  /**
   * @param {Workspace} workspace
   * @param {Entry} entry
   * @param {boolean} [explicit]
   */
  function prepare(workspace, entry, explicit = false) {
    if (entry.job) {
      entry.job.explicit ||= explicit;
      return entry.job.promise;
    }
    if (
      !entry.thread_failed &&
      entry.refresh_at !== null &&
      entry.refresh_at > Date.now()
    ) {
      return Promise.resolve(entry.value);
    }
    /** @type {(value: Observation|null) => void} */
    let finish = () => {};
    const promise = new Promise((resolve) => {
      finish = resolve;
    });
    const job = { workspace, entry, explicit, promise, resolve: finish };
    entry.job = job;
    workspace.waiting.add(job);
    ready.add(workspace);
    queueMicrotask(pump);
    return promise;
  }

  /**
   * @param {Workspace} workspace
   * @param {Entry} entry
   */
  function cancel(workspace, entry) {
    const job = entry.job;
    if (!job) {
      return;
    }
    workspace.waiting.delete(job);
    if (workspace.waiting.size === 0) {
      ready.delete(workspace);
    }
    delete entry.job;
    job.resolve(null);
  }

  /**
   * @param {Workspace} workspace
   * @param {string} id
   * @param {Entry} entry
   * @param {object} scope
   */
  function releaseEntry(workspace, id, entry, scope) {
    entry.scopes.delete(scope);
    if (entry.scopes.size === 0) {
      entry.value = null;
      workspace.dirty.delete(entry);
      if (!entry.job?.explicit) {
        cancel(workspace, entry);
        workspace.entries.delete(id);
      }
    }
  }

  /**
   * @param {Workspace} workspace
   * @param {object} scope
   */
  function release(workspace, scope) {
    const ids = workspace.scopes.get(scope);
    workspace.scopes.delete(scope);
    for (const id of ids ?? []) {
      const entry = workspace.entries.get(id);
      if (entry) {
        releaseEntry(workspace, id, entry, scope);
      }
    }
    if (workspace.scopes.size === 0) {
      clearInterval(workspace.refresh ?? undefined);
      clearTimeout(workspace.notification ?? undefined);
      workspace.refresh = null;
      workspace.notification = null;
      workspace.dirty.clear();
      workspace.onChange = null;
    }
    discardIdleWorkspace(workspace);
  }

  /**
   * @param {Workspace} workspace
   * @param {string} id
   * @param {Entry} entry
   */
  function invalidate(workspace, id, entry) {
    cancel(workspace, entry);
    forget(entry.row.id_key);
    workspace.dirty.delete(entry);
    workspace.entries.delete(id);
  }

  /**
   * @param {Workspace} workspace
   * @param {Entry} entry
   * @param {HistoricalRow} row
   */
  function replace(workspace, entry, row) {
    cancel(workspace, entry);
    workspace.dirty.delete(entry);
    entry.row = row;
    entry.value = null;
    entry.refresh_at = null;
    entry.thread_failed = false;
  }

  /**
   * @param {Workspace} workspace
   * @param {object} scope
   * @param {Iterable<any>} attempts
   * @param {string} root
   * @param {() => void} onChange
   * @param {boolean} revalidate
   * @param {(id: string, bead_id: string) => boolean} [confirmedMissing]
   */
  function sync(
    workspace,
    scope,
    attempts,
    root,
    onChange,
    revalidate,
    confirmedMissing
  ) {
    const previous = workspace.scopes.get(scope) ?? new Set();
    /** @type {Set<string>} */
    const ids = new Set();
    /** @type {Promise<Observation|null>[]} */
    const pending = [];
    for (const attempt of attempts) {
      if (typeof attempt?.attempt_id !== 'string') {
        continue;
      }
      const row = rowFor(root, attempt);
      const id = attempt.attempt_id;
      const old = workspace.entries.get(id);
      if (old && row?.key !== old.row.key) {
        if (!row) {
          invalidate(workspace, id, old);
        } else {
          replace(workspace, old, row);
        }
      }
      if (row) {
        ids.add(id);
        const entry = entryFor(workspace, row);
        entry.scopes.add(scope);
        if (entry.refresh_at === null || revalidate) {
          pending.push(prepare(workspace, entry));
        }
      }
    }
    for (const id of previous) {
      const entry = workspace.entries.get(id);
      if (entry && !ids.has(id)) {
        if (entry.row.bead_id && confirmedMissing?.(id, entry.row.bead_id)) {
          invalidate(workspace, id, entry);
          continue;
        }
        releaseEntry(workspace, id, entry, scope);
      }
    }
    workspace.scopes.set(scope, ids);
    workspace.onChange = onChange;
    if (workspace.refresh === null) {
      workspace.refresh = setInterval(() => {
        if (
          [...workspace.entries.values()].some(
            (entry) => entry.scopes.size > 0 && entry.job
          )
        ) {
          return;
        }
        for (const entry of workspace.entries.values()) {
          if (entry.scopes.size > 0 && !entry.thread_failed) {
            void prepare(workspace, entry);
          }
        }
      }, options.refreshMs ?? 30_000);
      workspace.refresh.unref();
    }
    return pending;
  }

  return {
    /**
     * @param {string} workspace
     * @param {any} attempt
     */
    prepareHistorical(workspace, attempt) {
      const root = path.resolve(workspace);
      const row = rowFor(root, attempt);
      if (!row) {
        return null;
      }
      const held = workspaceFor(root);
      const entry = entryFor(held, row);
      if (entry.row.key !== row.key) {
        if (entry.scopes.size > 0) {
          return null;
        }
        replace(held, entry, row);
      }
      return prepare(held, entry, true);
    },
    /**
     * @param {string} workspace
     * @param {Iterable<any>} attempts
     * @param {() => void} onChange
     * @param {(id: string, bead_id: string) => boolean} [confirmedMissing]
     */
    trackHistoricalQueue(workspace, attempts, onChange, confirmedMissing) {
      const root = path.resolve(workspace);
      return sync(
        workspaceFor(root),
        QUEUE_SCOPE,
        attempts,
        root,
        onChange,
        false,
        confirmedMissing
      );
    },
    /**
     * @param {string} workspace
     * @param {object} scope
     * @param {Iterable<any>} attempts
     * @param {() => void} onChange
     * @param {boolean} [revalidate]
     */
    trackHistoricalDetail(
      workspace,
      scope,
      attempts,
      onChange,
      revalidate = false
    ) {
      const root = path.resolve(workspace);
      return sync(
        workspaceFor(root),
        scope,
        attempts,
        root,
        onChange,
        revalidate,
        () => true
      );
    },
    /**
     * @param {string} workspace
     * @param {object} scope
     */
    releaseHistoricalDetail(workspace, scope) {
      const held = workspaces.get(path.resolve(workspace));
      if (held) {
        release(held, scope);
      }
    },
    /** @param {string} workspace */
    releaseHistorical(workspace) {
      const held = workspaces.get(path.resolve(workspace));
      if (held) {
        release(held, QUEUE_SCOPE);
      }
    },
    /** @param {(workspace: string) => boolean} retains */
    releaseHistoricalUnless(retains) {
      for (const [root, workspace] of workspaces) {
        if (!retains(root) && workspace.scopes.has(QUEUE_SCOPE)) {
          release(workspace, QUEUE_SCOPE);
        }
      }
    },
    /**
     * @param {string} workspace
     * @param {string} id
     * @param {any} [attempt]
     */
    get(workspace, id, attempt) {
      const root = path.resolve(workspace);
      const entry = workspaces.get(root)?.entries.get(id);
      if (
        !entry?.value ||
        (attempt && rowFor(root, attempt)?.key !== entry.row.key)
      ) {
        return null;
      }
      return entry.value;
    },
    /**
     * @param {string} workspace
     * @param {string} id
     */
    invalidate(workspace, id) {
      const root = path.resolve(workspace);
      const held = workspaces.get(root);
      const entry = held?.entries.get(id);
      if (held && entry) {
        invalidate(held, id, entry);
      }
      forget(`${root}\0${id}`);
      if (held) {
        discardIdleWorkspace(held);
      }
    },
    historicalStats() {
      return { body_reads, head_reads, entries: cache.size, bytes, evictions };
    },
    clear() {
      for (const workspace of workspaces.values()) {
        clearInterval(workspace.refresh ?? undefined);
        clearTimeout(workspace.notification ?? undefined);
        for (const entry of workspace.entries.values()) {
          cancel(workspace, entry);
        }
      }
      workspaces.clear();
      fail(worker);
      cache.clear();
      bytes = 0;
      evictions = 0;
      body_reads = 0;
      head_reads = 0;
    }
  };
}
