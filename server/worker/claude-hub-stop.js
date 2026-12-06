import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CORRECTION_PROMPT,
  answerDigest,
  readClaudeTurn,
  recordBackgroundStop
} from './claude-hub-turn.js';
import { readHubRecord } from './hub-attempt.js';
import { terminalResultOf } from './runner/session.js';

const [dir, attempt_id] = process.argv.slice(2);

/** @param {any} input */
function correctionDecision(input) {
  const owner = readHubRecord(dir, 'owner.json', attempt_id);
  if (
    input.hook_event_name !== 'Stop' ||
    process.env.BDUI_ATTEMPT_ID !== attempt_id ||
    !owner?.pane_id ||
    owner.pane_id !== process.env.HERDR_PANE_ID ||
    !input.session_id ||
    readHubRecord(dir, 'stop.json', attempt_id) ||
    readHubRecord(dir, 'exit.json', attempt_id)
  ) {
    return;
  }
  const binding = {
    dir,
    attempt_id,
    session_id: input.session_id
  };
  let turn = readClaudeTurn(input.transcript_path, binding);
  const reply = turn?.answer;
  const text = input.last_assistant_message?.trim();
  if (turn?.active && Array.isArray(input.background_tasks)) {
    const resumed_tasks = turn.resumed_task_ids;
    const ids = input.background_tasks
      .filter(
        (/** @type {any} */ task) =>
          task?.status === 'running' &&
          typeof task.id === 'string' &&
          (!resumed_tasks || resumed_tasks.includes(task.id))
      )
      .map((/** @type {any} */ task) => task.id);
    if (
      ids.length ||
      (turn.background_since !== null &&
        text &&
        (reply?.text.trim() !== text ||
          (reply && reply.end > turn.evidence_end)))
    ) {
      recordBackgroundStop(dir, {
        attempt_id,
        session_id: input.session_id,
        end: reply && reply.text.trim() === text ? reply.end : null,
        offset: turn.offset,
        digest: text ? answerDigest(text) : '',
        at: Date.now(),
        ids
      });
      if (ids.length) {
        return;
      }
      turn = readClaudeTurn(input.transcript_path, binding);
    }
  }
  if (
    !reply ||
    !turn ||
    !turn.active ||
    turn.answer?.end !== reply.end ||
    turn.background_since !== null ||
    (turn.pending_launch && !Array.isArray(input.background_tasks)) ||
    turn.reservation ||
    turn.provider_error ||
    reply.text.trim() !== text ||
    terminalResultOf(reply.text)
  ) {
    return;
  }
  // Publish only complete reservations. Concurrent Stop calls cannot replace
  // the winner, even if it exits before Claude receives its stdout.
  const tmp = path.join(dir, randomUUID());
  fs.writeFileSync(
    tmp,
    JSON.stringify({
      attempt_id,
      session_id: input.session_id,
      end: reply.end,
      at: Date.now()
    }),
    { flag: 'wx', mode: 0o600 }
  );
  try {
    fs.linkSync(tmp, path.join(dir, 'correction.json'));
  } finally {
    fs.unlinkSync(tmp);
  }
  process.stdout.write(
    JSON.stringify({ decision: 'block', reason: CORRECTION_PROMPT })
  );
}

try {
  correctionDecision(JSON.parse(fs.readFileSync(0, 'utf8')));
} catch (err) {
  if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') {
    process.stderr.write(
      'Worker Stop could not verify or reserve this turn.\n'
    );
  }
}
