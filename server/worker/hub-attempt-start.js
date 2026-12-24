import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { runShell } from '../bd.js';
import { withoutGrantText } from './grant-text.js';
import {
  ATTEMPT_PANE_MARKER,
  hubRecordAbsent,
  matchesHubBootstrap,
  readHubRecord,
  reserveHubRecord,
  writeHubRecord
} from './hub-attempt.js';
import { inspectProcess, processGroupAlive } from './process-controller.js';
import { agyTranscriptEvents } from './runner/agy.js';
import { adapterSpec } from './runner/index.js';
import { claudePrelaunchLoginAccount } from './runner/provider-outage.js';
import { runSession } from './runner/session.js';
import { createTailReader } from './runner/tail-reader.js';
import {
  SESSION_LANE_FORBIDDEN_ENV,
  sessionLaneWindowRow
} from './session-lane.js';
import { observeClaudeTranscript } from './session-log.js';
import { createSessionRefTranscript } from './session-ref-transcript.js';
import { resolveSessionFile } from './session-ref.js';
import {
  SESSION_LANE_PANE_MARKER,
  createTmuxLauncher,
  requestHerdrWindow
} from './tmux-launcher.js';
import {
  hasTaggedLeafLimitQuestion,
  leafLimitQuestionPolicy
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
 * Frame only an automatic cswap session launch. The child continues using the
 * pane's original terminal descriptors and foreground process group.
 */
async function claudeStartup() {
  const {
    claude_account,
    session_id,
    resume_session_id,
    cswap_path,
    fork_session
  } = spec.settings;
  if (
    spec.runner !== 'claude' ||
    spec.stream_job ||
    fork_session ||
    !spec.stderr_path ||
    !session_id ||
    !cswap_path ||
    spec.command !== cswap_path ||
    !claude_account ||
    spec.args[0] !== 'run' ||
    spec.args[1] !== claude_account ||
    spec.args[2] !== '--share-history' ||
    spec.args[3] !== '--' ||
    (resume_session_id && session_id !== resume_session_id)
  ) {
    return null;
  }
  try {
    const transcript_before = observeClaudeTranscript(session_id);
    if (
      transcript_before.kind === 'unknown' ||
      (!resume_session_id && transcript_before.kind !== 'absent')
    ) {
      return null;
    }
    const token = randomBytes(16).toString('hex');
    const begin = `[bdui-start:${token}]`;
    const end = `[bdui-end:${token}]`;
    const marker = `\n${begin}\n`;
    // Let Node's own startup diagnostics finish before framing child output.
    await new Promise((resolve) => setImmediate(resolve));
    if (fs.writeSync(1, marker) !== Buffer.byteLength(marker)) {
      return null;
    }
    return {
      begin,
      end,
      transcript_before,
      account: claude_account,
      session_id,
      start: resume_session_id ? 'resume' : 'new'
    };
  } catch {
    return null;
  }
}

/**
 * Require a unique refusal between this launch's two markers. The refusal
 * itself is the only accepted text within the frame, so prompts, echoed input
 * and multiple candidates never provide account evidence.
 *
 * @param {NonNullable<Awaited<ReturnType<typeof claudeStartup>>>} startup
 * @param {() => boolean} eligible
 */
async function collectClaudeStartup(startup, eligible) {
  try {
    const { begin, end, transcript_before, ...diagnostic } = startup;
    const marker = `\n${end}\n`;
    if (!eligible() || fs.writeSync(1, marker) !== Buffer.byteLength(marker)) {
      return null;
    }
    // The pane's terminal reader publishes asynchronously after the fd write.
    await delay(20);
    const reply = await requestHerdrWindow(
      'pane.read',
      {
        pane_id,
        source: 'recent_unwrapped',
        format: 'text',
        lines: 48
      },
      { timeout_ms: 500, max_bytes: 32 * 1024 }
    );
    if (!reply.ok) {
      return null;
    }
    const read = reply.result.read;
    if (
      read?.pane_id !== pane_id ||
      read.source !== 'recent_unwrapped' ||
      read.format !== 'text' ||
      typeof read.text !== 'string'
    ) {
      return null;
    }
    /** @type {string[]} */
    const lines = read.text
      .split(/\r?\n/)
      .map((/** @type {string} */ line) => line.trimEnd())
      .filter(Boolean);
    const from = lines.indexOf(begin);
    const to = lines.indexOf(end);
    const refusal = lines[from + 1];
    if (
      from < 0 ||
      from !== lines.lastIndexOf(begin) ||
      to !== from + 2 ||
      to !== lines.length - 1 ||
      claudePrelaunchLoginAccount(refusal) !== diagnostic.account ||
      !eligible()
    ) {
      return null;
    }
    // The screen alone cannot distinguish disabled echo from untouched input.
    const input = await requestHerdrWindow(
      'fork.window.read',
      {
        pane_id,
        action: 'close_pane'
      },
      { timeout_ms: 500, max_bytes: 32 * 1024 }
    );
    if (
      !input.ok ||
      input.result.code !== 'applied' ||
      input.result.target?.pane_id !== pane_id ||
      input.result.input_gen !== 0 ||
      input.result.pending !== false ||
      !eligible() ||
      !isDeepStrictEqual(
        transcript_before,
        observeClaudeTranscript(diagnostic.session_id)
      )
    ) {
      return null;
    }
    const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } =
      fs.constants;
    const fd = fs.openSync(
      spec.stderr_path,
      O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK,
      0o600
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0) {
        return null;
      }
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, refusal + '\n');
    } finally {
      fs.closeSync(fd);
    }
    return diagnostic;
  } catch {
    return null;
  }
}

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
  const launcher =
    spec.runner === 'codex' && !spec.settings.session_id
      ? createTmuxLauncher({
          runSessionHub: (args) =>
            runShell(path.join(os.homedir(), 'bin', 'session-hub'), args, {
              timeout_ms: 5000
            })
        })
      : null;
  let probing = false;
  let next_probe = 0;
  async function discover() {
    if (!launcher || probing || Date.now() < next_probe) {
      return;
    }
    probing = true;
    try {
      const listing = await launcher.listPanesExtended(
        SESSION_LANE_PANE_MARKER,
        true
      );
      if (
        !listing.ok ||
        !timer ||
        reader ||
        !hubRecordAbsent(dir, 'stop.json')
      ) {
        return;
      }
      const row = sessionLaneWindowRow(listing.rows, {
        ...identity,
        transport: 'hub'
      });
      if (
        row?.session_id &&
        row.pane === pane_id &&
        row.attempt_id === attempt_id &&
        matchesHubBootstrap(
          readHubRecord(dir, 'owner.json', attempt_id),
          identity
        )
      ) {
        reserveHubRecord(dir, 'conversation.json', {
          ...identity,
          session_id: row.session_id
        });
      }
    } finally {
      probing = false;
      next_probe =
        Date.now() + (Date.now() - launched_at < 300_000 ? 2000 : 30_000);
    }
  }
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
    if (!sid) {
      void discover().catch(() => {
        // A transient lookup failure must not stop the independent Worker binding.
      });
      return;
    }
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
              ? agyTranscriptEvents(raw).map(withoutGrantText)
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
      timer = undefined;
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
    const startup = await claudeStartup();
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
          if (reason && spec.env?.BDUI_SESSION_CONTROL && !spec.stream_job) {
            return null;
          }
          if (
            !reason ||
            spec.stream_job ||
            !question_policy ||
            spec.env?.[question_policy.readiness_env] !==
              question_policy.readiness_value
          ) {
            return reason;
          }
          return hasTaggedLeafLimitQuestion(raw, spec.bead_id) ? null : reason;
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
    let stopped = false;
    let ended = false;
    const cleanup = observeStop(() => {
      stopped = true;
      if (!ended) {
        handle.kill();
      }
    });
    writeHubRecord(dir, 'runner.json', {
      ...identity,
      guard_mirror: handle.guard_mirror,
      ...(startup ? { startup_capture: true } : {})
    });
    handle.events.on('session_id', (session_id) => {
      const record = { ...identity, session_id };
      if (spec.runner === 'codex' && !spec.stream_job) {
        reserveHubRecord(dir, 'conversation.json', record);
      } else {
        writeHubRecord(dir, 'conversation.json', record);
      }
    });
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
    const verdict = await handle.done;
    ended = true;
    /** @type {Awaited<ReturnType<typeof collectClaudeStartup>>} */
    let diagnostic = null;
    try {
      if (
        startup &&
        verdict.exit === 1 &&
        !verdict.blocked &&
        verdict.raw.length === 0
      ) {
        diagnostic = await collectClaudeStartup(
          startup,
          () =>
            !stopped &&
            hubRecordAbsent(dir, 'stop.json') &&
            hubRecordAbsent(dir, 'initialized.json')
        );
      }
    } finally {
      cleanup();
    }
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
      ...(diagnostic ? { startup_diagnostic: diagnostic } : {}),
      verdict: { ...verdict, events: [], raw: [] },
      at: Date.now()
    });
  } else {
    const interactive_env = { ...process.env, ...spec.env };
    for (const name of SESSION_LANE_FORBIDDEN_ENV) {
      delete interactive_env[name];
    }
    if (
      spec.env?.BDUI_SESSION_CONTROL ||
      spec.env?.BDUI_WORKER_DECISION === '1'
    ) {
      interactive_env.BDUI_ATTEMPT_ID = attempt_id;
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
