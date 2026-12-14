import { parseExecReceipt } from '../workflow-enrich.js';
import {
  createCompareSources,
  observedByWorker,
  prepareDirectIntervals
} from './compare-direct-sessions.js';
import {
  directEvidenceStore,
  evidenceKey,
  executionKey,
  receiptKey
} from './compare-evidence-store.js';
import { parseSessionRef } from './session-ref.js';
import { workspaceStateDir } from './state-paths.js';

/** @typedef {Record<string,any>} Row */
/** @type {Map<string,{start:number,ready:Promise<number>|null,failed:boolean}>} */
const boundaries = new Map();
/** @type {Map<string,Map<string,string>>} */
const failures = new Map();
/** @type {Map<string,string>} */
const failed_sources = new Map();

/**
 * @param {string} root
 * @param {string} scope
 * @param {string|null} reason
 */
function warning(root, scope, reason) {
  const current = failures.get(root) ?? new Map();
  if (reason) {
    current.set(scope, reason);
  } else {
    current.delete(scope);
  }
  if (current.size) {
    failures.set(root, current);
  } else {
    failures.delete(root);
  }
}

/** @param {string} root */
export function directHistoryWarning(root) {
  return failures.get(root)?.values().next().value;
}

/**
 * Keep the initial successful generation as a baseline. Its issues may be
 * years old, so no transcript discovery runs for that generation.
 *
 * @param {string} root
 * @param {number} start
 * @param {Map<string,Row>} current
 * @param {Map<string,Row>|null} previous
 */
export async function recordDirectChanges(root, start, current, previous) {
  const store = directEvidenceStore(workspaceStateDir(root));
  const state = boundaries.get(root) ?? { start, ready: null, failed: false };
  boundaries.set(root, state);
  if (
    state.failed &&
    previous &&
    current.size === previous.size &&
    ![...current].some(([id, row]) => {
      const old = previous.get(id);
      return (
        !old ||
        old.updated_at !== row.updated_at ||
        old.status !== row.status ||
        old.metadata?.session_ref !== row.metadata?.session_ref ||
        old.metadata?.exec_receipt !== row.metadata?.exec_receipt
      );
    })
  ) {
    return;
  }
  state.ready ??= store.activate(state.start);
  let lower;
  try {
    lower = await state.ready;
    state.failed = false;
    warning(root, 'boundary', null);
  } catch {
    state.ready = null;
    state.failed = true;
    warning(root, 'boundary', 'direct_recording_failed');
    return;
  }
  try {
    if (!previous) {
      return;
    }
    const changed = new Map();
    for (const [id, row] of current) {
      const before = previous.get(id);
      if (!row.metadata?.session_ref || !row.metadata.exec_receipt) {
        continue;
      }
      if (
        before?.status !== row.status ||
        before?.metadata?.session_ref !== row.metadata.session_ref ||
        before?.metadata?.exec_receipt !== row.metadata.exec_receipt ||
        before?.metadata?.pr_url !== row.metadata.pr_url ||
        before?.metadata?.impl_review !== row.metadata.impl_review
      ) {
        changed.set(id, row);
      }
    }
    if (!changed.size) {
      return;
    }
    const { compareIssueIndex } = await import('./compare-projection.js');
    const { getWorkerRuntime } = await import('./runtime.js');
    const queue = getWorkerRuntime().queueStore;
    const workspace = {
      root_dir: root,
      issues: compareIssueIndex(root, { peek: () => ({ id_index: changed }) }),
      attempts: [...changed.keys()].flatMap((id) =>
        queue.readAttemptsForBead(root, id)
      )
    };
    const intervals = await prepareDirectIntervals(
      [workspace],
      { until: null },
      createCompareSources()
    );
    for (const [attempt, observe] of intervals) {
      try {
        if (
          Number.isFinite(attempt.finished_at) &&
          attempt.finished_at < lower
        ) {
          continue;
        }
        await saveDirectHistory(root, { ...attempt, ...(await observe()) });
      } catch {
        warning(root, attempt.attempt_id, 'direct_recording_failed');
      }
    }
    warning(root, 'snapshot', null);
  } catch {
    warning(root, 'snapshot', 'direct_recording_failed');
  }
}

/**
 * A retained interval must still match both the issue's session reference
 * and the commit of its verified receipt. It never becomes a queue record.
 *
 * @param {import('./compare-direct-sessions.js').DirectWorkspace} workspace
 * @param {Map<Row,()=>Promise<Row>>} intervals
 */
export async function restoreDirectHistory(workspace, intervals) {
  const root = workspace.root_dir;
  const store = directEvidenceStore(workspaceStateDir(root));
  const pending = Object.entries(workspace.issues ?? {}).values();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (const [bead, issue] of pending) {
        if (!issue.session_ref || !issue.exec_receipt) {
          continue;
        }
        try {
          const receipt = parseExecReceipt(issue.exec_receipt);
          if (!receipt?.sha) {
            continue;
          }
          const refs = parseSessionRef(issue.session_ref);
          const records = await store.read(bead);
          warning(root, bead, null);
          for (const record of records) {
            const entry = refs.find(
              (item) =>
                item.provider === record.runner &&
                executionKey({
                  runner: item.provider,
                  session_id: item.session_id
                }) === record.execution
            );
            if (
              !entry ||
              record.commit !== evidenceKey(receipt.sha) ||
              record.receipt !== receiptKey(receipt)
            ) {
              continue;
            }
            const live = workspace.attempts.find(
              (item) => item.attempt_id === record.attempt_id
            );
            if (live) {
              if (
                live.direct_sha === receipt.sha &&
                receiptKey(live.receipt_check?.checks?.exec_receipt) ===
                  record.receipt &&
                live.started_at === record.started_at &&
                live.finished_at === record.finished_at &&
                executionKey(live) === record.execution
              ) {
                live.role_evidence = record;
              }
              continue;
            }
            const attempt = {
              attempt_id: record.attempt_id,
              bead_id: bead,
              runner: record.runner,
              session_id: entry.session_id,
              kind: 'implementation',
              status: 'done',
              started_at: record.started_at,
              finished_at: record.finished_at,
              effort: record.effort,
              direct_sha: receipt.sha,
              direct_outcome: record.landed
                ? { kind: 'landed', evidence: 'closed' }
                : { kind: 'in_flight', evidence: null },
              receipt_check: { ok: true, checks: { exec_receipt: receipt } },
              role_evidence: record,
              observation_checked: true
            };
            if (observedByWorker(workspace, attempt)) {
              continue;
            }
            workspace.attempts.push(attempt);
            intervals.set(attempt, async () => ({
              implementation: record.implementation
            }));
          }
        } catch {
          warning(root, bead, 'direct_recording_failed');
        }
      }
    })
  );
}

/**
 * @param {string} root
 * @param {Row} attempt
 */
export async function saveDirectHistory(root, attempt) {
  const scope = attempt.attempt_id;
  const key = evidenceKey([root, scope]);
  const signature = evidenceKey([
    attempt.source_version,
    attempt.finished_at,
    attempt.receipt_check?.checks?.exec_receipt,
    attempt.implementation?.executors
  ]);
  if (failed_sources.get(key) === signature) {
    return;
  }
  try {
    const ready = boundaries.get(root)?.ready;
    if (!ready) {
      return;
    }
    const lower = await ready;
    if (attempt.finished_at < lower && Number.isFinite(attempt.finished_at)) {
      return;
    }
    const reason = await directEvidenceStore(workspaceStateDir(root)).save(
      attempt
    );
    warning(root, scope, reason);
    if (!reason) {
      failed_sources.delete(key);
      return;
    }
  } catch {
    warning(root, scope, 'direct_recording_failed');
  }
  failed_sources.set(key, signature);
  if (failed_sources.size > 512) {
    failed_sources.delete([...failed_sources.keys()][0]);
  }
}
