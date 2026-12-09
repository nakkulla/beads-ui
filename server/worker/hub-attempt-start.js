import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ATTEMPT_PANE_MARKER,
  matchesHubBootstrap,
  readHubRecord,
  writeHubRecord
} from './hub-attempt.js';
import { inspectProcess, processGroupAlive } from './process-controller.js';
import { agyTranscriptEvents } from './runner/agy.js';
import { adapterSpec } from './runner/index.js';
import { runSession } from './runner/session.js';
import { createTailReader } from './runner/tail-reader.js';
import { SESSION_LANE_FORBIDDEN_ENV } from './session-lane.js';
import { createSessionRefTranscript } from './session-ref-transcript.js';
import { resolveSessionFile } from './session-ref.js';
import {
  leafLimitQuestionPolicy,
  parseLeafLimitQuestionTag
} from './work-recovery-policy.js';

// session-hub starts this entry point in the pane after cleaning its login
// environment. Only the private reservation supplies Worker-owned overrides.
const [dir, attempt_id] = process.argv.slice(2);
const spec = readHubRecord(dir, 'command.json', attempt_id);
const pane_id = process.env.HERDR_PANE_ID;
const launched_at = Date.now();
if (!spec || !pane_id || fs.realpathSync(spec.cwd) !== fs.realpathSync('.')) {
  throw new Error('hub_attempt_identity_mismatch');
}
fs.closeSync(fs.openSync(path.join(dir, 'started'), 'wx', 0o600));
const pane_process = inspectProcess(process.pid);
const identity = {
  attempt_id,
  bead_id: spec.bead_id,
  mux: 'herdr',
  pane_id,
  bootstrap_pid: process.pid,
  bootstrap_started_at: pane_process.started_at ?? null,
  pane_group: pane_process.ok ? pane_process.pgid : null
};
writeHubRecord(dir, 'owner.json', identity);
fs.unlinkSync(path.join(dir, 'command.json'));
const pane_group = pane_process.ok ? pane_process.pgid : null;

/**
 * Signal the pane group only if the bootstrap itself still leads it. The
 * signal handler runs in that group too and must forward at most once.
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function paneStop(child) {
  let sent = false;
  return () => {
    if (!sent) {
      sent = true;
      if (pane_group === process.pid) {
        process.kill(-pane_group, 'SIGTERM');
      } else {
        child.kill('SIGTERM');
      }
    }
  };
}

/** @param {string|null} session_id */
function transcript(session_id) {
  if (!session_id) {
    return null;
  }
  return resolveSessionFile(
    { provider: spec.runner, session_id, host: os.hostname(), index: 0 },
    { sessions_root: spec.settings.sessions_root || undefined }
  ).file;
}

/**
 * Feed only this run's transcript suffix to the ordinary command guard. The
 * terminal stays attached to the CLI while the log stores runner events.
 *
 * @param {string} file
 * @param {number} offset
 * @param {(line:string) => void} onLine
 */
function interactiveSource(file, offset, onLine) {
  const adapter = createSessionRefTranscript(spec.runner, {
    command_starts: true,
    task_notifications: true
  });
  let initialized = false;
  /** @type {ReturnType<typeof createTailReader>|null} */
  let reader = null;
  /** @type {ReturnType<typeof setInterval>|undefined} */
  let timer;
  function bind() {
    if (reader) {
      return;
    }
    const sid =
      spec.settings.session_id ||
      readHubRecord(dir, 'conversation.json', attempt_id)?.session_id;
    const target = transcript(sid);
    if (!target) {
      return;
    }
    reader = createTailReader({
      file: target,
      start_offset: offset,
      onLine(line) {
        let records;
        try {
          const raw = JSON.parse(line);
          if (
            spec.settings.fork_session &&
            !(Date.parse(raw.timestamp ?? raw.created_at) >= launched_at)
          ) {
            return;
          }
          if (
            spec.runner === 'codex' &&
            raw.type === 'event_msg' &&
            ['task_started', 'task_complete', 'turn_aborted'].includes(
              raw.payload?.type
            ) &&
            Date.parse(raw.timestamp) >= launched_at
          ) {
            writeHubRecord(dir, 'activity.json', {
              attempt_id,
              session_id: sid,
              at: Date.parse(raw.timestamp),
              state: raw.payload.type === 'task_started' ? 'running' : 'idle'
            });
          }
          records =
            spec.runner === 'agy'
              ? agyTranscriptEvents(raw)
              : adapter.project(line);
        } catch {
          return;
        }
        if (!initialized) {
          writeHubRecord(dir, 'initialized.json', {
            ...identity,
            session_id: sid
          });
          initialized = true;
        }
        for (const record of records) {
          const text = JSON.stringify(record);
          fs.appendFileSync(file, text + '\n', { mode: 0o600 });
          onLine(text);
        }
      }
    });
    reader.start();
  }
  return {
    start() {
      bind();
      timer = setInterval(bind, 250);
    },
    drain() {
      bind();
      reader?.drain();
    },
    stop() {
      clearInterval(timer);
      reader?.stop();
    }
  };
}

/** @param {() => void} stop */
function observeStop(stop) {
  const timer = setInterval(() => {
    const request = readHubRecord(dir, 'stop.json', attempt_id);
    if (
      request &&
      (!request.evidence ||
        (Number.isFinite(identity.bootstrap_started_at) &&
          matchesHubBootstrap(request, identity)))
    ) {
      stop();
    }
  }, 250);
  process.on('SIGHUP', stop);
  process.on('SIGTERM', stop);
  return () => {
    clearInterval(timer);
    process.off('SIGHUP', stop);
    process.off('SIGTERM', stop);
  };
}

try {
  execFileSync('herdr', [
    'pane',
    'report-metadata',
    pane_id,
    '--source',
    'beads-ui',
    '--token',
    ATTEMPT_PANE_MARKER.slice(1) + '=' + attempt_id
  ]);
  if (spec.automatic) {
    const resumed = transcript(spec.settings.resume_session_id);
    const offset =
      resumed && spec.settings.session_id === spec.settings.resume_session_id
        ? fs.statSync(resumed).size
        : 0;
    if (spec.settings.task_prompt && !spec.stream_job) {
      writeHubRecord(dir, 'turn.json', {
        attempt_id,
        session_id: spec.settings.session_id,
        task_prompt: spec.settings.task_prompt,
        offset,
        launched_at
      });
    }
    const log_path = spec.log_path || path.join(dir, 'runner.jsonl');
    /** @type {import('node:child_process').ChildProcess|undefined} */
    let child;
    let stop_foreground = () => {};
    const adapter = adapterSpec(spec.runner);
    const question_policy = leafLimitQuestionPolicy();
    const handle = runSession(
      {
        ...adapter,
        detectQuestion(raw) {
          const reason = adapter.detectQuestion(raw);
          if (
            !reason ||
            spec.stream_job ||
            !question_policy ||
            spec.env?.[question_policy.readiness_env] !==
              question_policy.readiness_value
          ) {
            return reason;
          }
          const content = raw?.message?.content;
          const tagged =
            Array.isArray(content) &&
            content.some(
              (/** @type {any} */ item) =>
                item?.type === 'tool_use' &&
                item.name === 'AskUserQuestion' &&
                Array.isArray(item.input?.questions) &&
                item.input.questions.some((/** @type {any} */ question) =>
                  parseLeafLimitQuestionTag(spec.bead_id, question?.question)
                )
            );
          return tagged ? null : reason;
        },
        buildArgv: () => spec
      },
      { id: spec.bead_id },
      spec.cwd,
      { ...spec.settings, log_path, stderr_path: spec.stderr_path },
      {
        spawn_impl(command, args, options) {
          child = spawn(
            command,
            args,
            spec.stream_job
              ? options
              : { ...options, stdio: 'inherit', detached: false }
          );
          stop_foreground = paneStop(child);
          return /** @type {any} */ (child);
        },
        ...(spec.stream_job
          ? {}
          : {
              kill_impl: () => stop_foreground(),
              makeLineSource: ({ onLine }) =>
                interactiveSource(log_path, offset, onLine)
            })
      }
    );
    const cleanup = observeStop(() => handle.kill());
    writeHubRecord(dir, 'runner.json', {
      ...identity,
      guard_mirror: handle.guard_mirror
    });
    handle.events.on('session_id', (session_id) =>
      writeHubRecord(dir, 'conversation.json', { ...identity, session_id })
    );
    handle.events.on('raw', (raw) => {
      if (raw.type === 'system' && raw.subtype === 'init') {
        writeHubRecord(dir, 'initialized.json', {
          ...identity,
          session_id: raw.session_id
        });
      }
    });
    if (spec.stream_job) {
      handle.events.on('event', (event) => {
        if (event.message) {
          process.stdout.write(event.message + '\n');
        }
      });
    }
    const verdict = await handle.done.finally(cleanup);
    while (
      spec.stream_job &&
      handle.pid &&
      processGroupAlive(handle.pid) !== false
    ) {
      await delay(250);
    }
    writeHubRecord(dir, 'exit.json', {
      ...identity,
      pane_group,
      code: verdict.exit,
      verdict: { ...verdict, events: [], raw: [] },
      at: Date.now()
    });
  } else {
    const interactive_env = { ...process.env, ...spec.env };
    for (const name of SESSION_LANE_FORBIDDEN_ENV) {
      delete interactive_env[name];
    }
    const child = spawn(spec.command, spec.args, {
      stdio: 'inherit',
      env: interactive_env
    });
    const cleanup = observeStop(paneStop(child));
    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    }).finally(cleanup);
    writeHubRecord(dir, 'exit.json', {
      ...identity,
      pane_group,
      ...exit,
      at: Date.now()
    });
  }
} catch (err) {
  writeHubRecord(dir, 'exit.json', {
    ...identity,
    code: null,
    error: String(err),
    at: Date.now()
  });
}
// The server can restart after the runner ended and before settlement. Keep
// the pane until that specific attempt's settlement (or pause) releases it.
while (!readHubRecord(dir, 'release.json', attempt_id)) {
  await delay(250);
}
writeHubRecord(dir, 'released.json', identity);
