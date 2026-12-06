import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanLines } from './claude-hub-turn.js';
import { hubAttemptDirectory, readHubRecord } from './hub-attempt.js';
import { resolveSessionFile } from './session-ref.js';
import {
  beadSessionLogPath,
  beadSessionStderrPath,
  codexSessionsRoot
} from './state-paths.js';

/**
 * @param {string} workspace
 * @param {import('./queue-store.js').Attempt} attempt
 */
function workerStoppedCommentary(workspace, attempt) {
  const { attempt_id, bead_id, session_id, started_at } = attempt;
  if (
    attempt.hub_retry_excluded ||
    attempt.cause !== 'session_failed:no_result' ||
    attempt.retry?.cause !== attempt.cause ||
    attempt.transport !== 'hub' ||
    attempt.exec === 'session' ||
    attempt.runner !== 'codex' ||
    !session_id ||
    started_at === null ||
    attempt.exit !== null ||
    attempt.verify_result ||
    attempt.quickfix_landing ||
    attempt.merge_sha ||
    attempt.receipt_check
  ) {
    return false;
  }
  const dir = hubAttemptDirectory(workspace, attempt_id);
  const stop = readHubRecord(dir, 'stop.json', attempt_id);
  const exit = readHubRecord(dir, 'exit.json', attempt_id);
  const verdict = exit?.verdict;
  const summary = verdict?.summary;
  if (
    stop?.reason !== 'no_result' ||
    exit?.bead_id !== bead_id ||
    exit.pane_id !== attempt.interactive?.pane_id ||
    exit.code !== null ||
    verdict?.reason !== 'no_result' ||
    verdict.success !== false ||
    verdict.blocked !== false ||
    verdict.terminal_result !== null ||
    typeof summary !== 'string' ||
    !summary ||
    summary !== attempt.cause_detail?.summary ||
    summary !== attempt.interactive?.last_message_excerpt ||
    fs.existsSync(path.join(dir, 'result.json'))
  ) {
    return false;
  }
  const at = fs.statSync(path.join(dir, 'stop.json')).mtimeMs;
  if (
    !(
      started_at < at &&
      at < exit.at &&
      exit.at <= (attempt.finished_at ?? 0)
    ) ||
    fs.statSync(beadSessionStderrPath(workspace, bead_id, attempt_id)).size !==
      0
  ) {
    return false;
  }
  const file = beadSessionLogPath(workspace, bead_id, attempt_id);
  let message = null;
  let conflicting = false;
  scanLines(file, 0, fs.statSync(file).size, (row) => {
    if (row.type === 'item.completed' && row.item?.type === 'agent_message') {
      message = row.item.text;
    }
    if (
      ['error', 'turn.failed', 'turn.completed'].includes(row.type) ||
      ['failed', 'error'].includes(row.item?.status) ||
      /\b(?:git\s+push|gh\s+pr\s+(?:create|merge)|bd\s+close)\b/.test(
        row.item?.command || ''
      )
    ) {
      conflicting = true;
    }
  });
  if (conflicting || message !== summary) {
    return false;
  }
  const { file: rollout } = resolveSessionFile(
    {
      provider: 'codex',
      session_id,
      host: os.hostname(),
      index: 0
    },
    {
      sessions_root: codexSessionsRoot({ codex_account: attempt.codex_account })
    }
  );
  if (!rollout) {
    return false;
  }
  let progress = false;
  scanLines(rollout, 0, fs.statSync(rollout).size, (row) => {
    const when = Date.parse(row.timestamp);
    if (!(when >= started_at && when <= at)) {
      return;
    }
    const p = row.payload;
    if (
      row.type === 'response_item' &&
      p?.role === 'assistant' &&
      p.type === 'message'
    ) {
      progress =
        p.phase === 'commentary' &&
        Array.isArray(p.content) &&
        p.content.some(
          (/** @type {any} */ part) =>
            part.type === 'output_text' && part.text === summary
        );
      if (p.phase === 'final_answer') {
        conflicting = true;
      }
    }
    if (
      row.type === 'event_msg' &&
      ['task_complete', 'error', 'turn_aborted'].includes(p?.type)
    ) {
      conflicting = true;
    }
  });
  return progress && !conflicting;
}

/**
 * Apply newly proven historical corrections to the same counters the queue
 * reducer and card read. Status, due times, and exhaustion stay as recorded.
 *
 * @param {string} workspace
 * @param {import('./queue-store.js').Queue} queue
 */
export function correctHubRetryHistory(workspace, queue) {
  const attempts = Object.values(queue.attempts);
  for (const source of attempts) {
    try {
      if (
        !source.retry?.origin_attempt_id ||
        !workerStoppedCommentary(workspace, source)
      ) {
        continue;
      }
    } catch {
      continue;
    }
    source.hub_retry_excluded = true;
    const origin = source.retry.origin_attempt_id;
    for (const later of attempts) {
      if (
        later.bead_id === source.bead_id &&
        later.retry?.origin_attempt_id === origin &&
        (later.started_at ?? 0) >= (source.started_at ?? 0)
      ) {
        later.retry.recorded_attempts ??= later.retry.attempts;
        later.retry.attempts = Math.max(0, later.retry.attempts - 1);
      }
    }
    for (const line of queue.lineages) {
      if (
        line.bead_id === source.bead_id &&
        line.origin_attempt_id === origin
      ) {
        line.attempts = Math.max(0, line.attempts - 1);
      }
    }
  }
}
