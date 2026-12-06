import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CORRECTION_PROMPT, readClaudeTurn } from './claude-hub-turn.js';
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
    input.background_tasks?.length ||
    readHubRecord(dir, 'stop.json', attempt_id) ||
    readHubRecord(dir, 'exit.json', attempt_id)
  ) {
    return;
  }
  const turn = readClaudeTurn(input.transcript_path, {
    dir,
    attempt_id,
    session_id: input.session_id
  });
  const reply = turn?.answer;
  if (
    !reply ||
    turn.reservation ||
    turn.provider_error ||
    reply.text.trim() !== input.last_assistant_message?.trim() ||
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
