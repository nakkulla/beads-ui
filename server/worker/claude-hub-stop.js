import fs from 'node:fs';
import {
  answerDigest,
  readClaudeTurn,
  recordBackgroundStop
} from './claude-hub-turn.js';
import { readHubRecord } from './hub-attempt.js';

const [dir, attempt_id] = process.argv.slice(2);

/** @param {any} input */
function observeBackgroundTasks(input) {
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
  const turn = readClaudeTurn(input.transcript_path, binding);
  const live = turn?.resumed ?? turn;
  const reply = live?.answer;
  const text = input.last_assistant_message?.trim();
  if (turn && live?.active && Array.isArray(input.background_tasks)) {
    const resumed_tasks = turn.resumed ? null : turn.resumed_task_ids;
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
      (live.background_since !== null &&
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
    }
  }
}

try {
  observeBackgroundTasks(JSON.parse(fs.readFileSync(0, 'utf8')));
} catch (err) {
  if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') {
    process.stderr.write('Worker Stop could not read background activity.\n');
  }
}
