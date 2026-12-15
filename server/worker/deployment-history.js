/**
 * Only durable changes to a deployment's outcome enter the diagnostic
 * history. The host library owns record validation, deduplication and pruning.
 *
 * @import { Queue, RepoOperation } from './queue-store.js'
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRepoOperationRunner } from './repo-operation-runner.js';
import { WAIT_LIMIT_MS, supportsPressure } from './verification-records.js';

const run = promisify(execFile);
const runtime = path.join(
  os.homedir(),
  '.local',
  'share',
  'projectmgr',
  'current',
  'src'
);
const record = `import json, sys
sys.path.insert(0, sys.argv[1])
from shell.lib.verification_resources.history import record
record(**json.loads(sys.argv[2]))
`;

/** @param {RepoOperation} op */
function outcomeOf(op) {
  if (op.execution_hold) {
    return 'unknown';
  }
  switch (op.state) {
    case 'cancelled':
      return op.cancellation_reason === 'deploy_skipped'
        ? 'skipped'
        : 'cancelled';
    case 'succeeded':
      return op.covered_by || !op.log_path ? 'skipped' : 'success';
    case 'retry_pending':
    case 'failed': {
      const failure = op.failure ?? op.retry?.first_failure;
      if (failure?.code === 'condition_wait') {
        return 'condition_wait';
      }
      return failure?.interrupted || failure?.code === 'timeout'
        ? 'unknown'
        : 'failed';
    }
    default:
      return null;
  }
}

/**
 * @param {string} workspace
 * @param {Queue} previous
 * @param {Queue} current
 * @param {string} [home]
 */
export async function recordDeployment(
  workspace,
  previous,
  current,
  home = os.homedir()
) {
  if (!supportsPressure(workspace)) {
    return;
  }
  for (const [id, op] of Object.entries(current.repo_operations)) {
    const old = previous.repo_operations[id];
    if (
      op.kind !== 'deploy' ||
      !old ||
      op.repo_id !== workspace ||
      (op.state === old.state && op.execution_hold === old.execution_hold)
    ) {
      continue;
    }
    const outcome = outcomeOf(op);
    if (!outcome) {
      continue;
    }
    const request =
      op.manual_request &&
      current.manual_deploy_requests.find(
        (row) => row.operation_id === op.manual_request
      );
    const retry = !!op.retry?.consumed_key;
    const marker = createRepoOperationRunner().readMarker(
      workspace,
      id,
      op.attempt_id
    );
    const matched =
      marker &&
      marker.target_sha === op.target_sha &&
      marker.started_at <= marker.finished_at &&
      (!retry || marker.started_at >= (op.retry?.first_failed_at ?? Infinity))
        ? marker
        : null;
    const finished_ms =
      matched?.finished_at ??
      op.finished_at ??
      op.retry?.first_failed_at ??
      Date.now();
    const executed =
      outcome !== 'skipped' &&
      outcome !== 'cancelled' &&
      (matched || (op.log_path && old.state === 'running'));
    const started_ms = executed
      ? (matched?.started_at ?? (retry ? null : op.started_at) ?? finished_ms)
      : finished_ms;
    const wait = old.resource_wait;
    const pressure_wait_ms =
      old.pressure_wait_ms ??
      (wait
        ? Math.max(
            0,
            Math.min(WAIT_LIMIT_MS, finished_ms - wait.wait_started_ms)
          )
        : 0);
    const fingerprint =
      op.failure?.fingerprint ?? op.retry?.first_failure?.fingerprint;
    const fields = {
      workspace: path.basename(workspace),
      request_id: request ? request.request_id : id,
      run_id: id + (retry ? '/retry' : ''),
      attempt_id: op.attempt_id,
      stage: 'deploy',
      target_sha: op.target_sha,
      started_ms,
      finished_ms,
      pressure_wait_ms,
      reason:
        pressure_wait_ms === WAIT_LIMIT_MS
          ? 'limit'
          : (wait?.wait_reason ?? old.pressure_reason ?? null),
      failure_hash:
        outcome === 'failed' &&
        fingerprint &&
        /^[0-9a-f]{64}$/.test(fingerprint)
          ? fingerprint
          : null,
      executed: executed ? 1 : 0,
      failed: Number(outcome === 'failed'),
      unknown: Number(outcome === 'unknown'),
      outcome
    };
    const { stderr } = await run(
      'python3',
      ['-I', '-c', record, runtime, JSON.stringify(fields)],
      {
        env: { PATH: process.env.PATH, HOME: home },
        timeout: 5000,
        maxBuffer: 4096
      }
    );
    if (stderr) {
      throw new Error('deployment history unavailable');
    }
  }
}
