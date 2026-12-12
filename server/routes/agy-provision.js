import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** @import { LoginMode, LoginResult, LoginState, RunCommand } from './account-login.js' */
/** @import { AgyLoginDeps } from './account-login.js' */

/**
 * @typedef {'ready'|'unverified'|'needs_login'} Readiness
 * @typedef {'isolated'|'shared'} AuthStage
 * @typedef {AuthStage|'verify'|'recover'} Stage
 * @typedef {{ slot: string, email: string }} Target
 * @typedef {Target & { mode: LoginMode, number: number|null }} RequestTarget
 * @typedef {{ isolated: Readiness, shared: Readiness }} ReadinessPair
 * @typedef {ReadinessPair & { ok: true, next: Stage|'wait'|null } | { ok: false, error: string, next: 'recover'|'wait'|null }} Answer
 * @typedef {Target & { id: string, mode: LoginMode, owner: string, server_id: string, server_pid: number, stage: Stage|null, child_pid: number|null }} RecordEntry
 * @typedef {RequestTarget & {
 *   id: string, record: RecordEntry|null, running: boolean, stopped: 'cancelled'|'expired'|null,
 *   state: LoginState, error: string|null, result: LoginResult|null, revision: number,
 *   readiness: ReadinessPair, stage: Stage|null, action: 'choose'|'retry'|'wait'|null,
 *   authorization: { id: string, url: string, send: (code: string) => boolean }|null,
 *   cancelChild: (() => void)|null, sent: boolean, timer: ReturnType<typeof setTimeout>|null
 * }} Job
 */

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ID = /^[0-9a-f-]{36}$/;
const OWNER = /^bdui:[1-9][0-9]*:[0-9a-f-]{36}$/;
const AUTH_STAGES = ['isolated', 'shared'];
const RECORD_STAGES = [...AUTH_STAGES, 'verify'];
const READINESS = ['ready', 'unverified', 'needs_login'];
const FAILURES = new Set([
  'account_in_other_slot',
  'account_mismatch',
  'bad_account_home',
  'busy',
  'cancelled',
  'checkpoint_pending',
  'keychain_unavailable',
  'login_failed',
  'login_unverified',
  'provision_unsupported',
  'restore_pending',
  'slot_unreadable',
  'verification_required'
]);
const MAX_OUTPUT = 16 * 1024;

const CLAIM_LOCK = `import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
print("locked", flush=True)
sys.stdin.buffer.read()
`;

// The same pid execs agy-auth after the server records it. EOF before the
// gate opens means the server died or could not commit the record.
const EXEC_GATE = `import os, sys
if os.read(4, 1) == b"1":
    os.close(4)
    os.execv(sys.argv[1], sys.argv[1:])
`;

/** @param {string} value */
function jsonObject(value) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** @param {unknown} value */
function positivePid(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** @param {Target} a - @param {Target} b */
function sameTarget(a, b) {
  return a.slot.toLowerCase() === b.slot.toLowerCase() && a.email === b.email;
}

/** @param {Target} target - @param {any} frame */
function matches(target, frame) {
  return frame && frame.slot === target.slot && frame.account === target.email;
}

/** @param {any} frame - @param {Target} target @param {AuthStage} stage */
function authorizationUrl(frame, target, stage) {
  if (
    !matches(target, frame) ||
    frame.event !== 'authorization' ||
    frame.stage !== stage ||
    typeof frame.url !== 'string' ||
    frame.url.length > 4096 ||
    /[^!-~]|\\/.test(frame.url)
  ) {
    return null;
  }
  // Match the producer's literal host and path, before URL normalization.
  return /^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^#]+$/.test(
    frame.url
  )
    ? frame.url
    : null;
}

/**
 * Validate the response for one exact invocation. The status command omits
 * stage on success and emits stage:null on failure.
 *
 * @param {{ code: number|null, stdout: string }} output
 * @param {Target} target
 * @param {Stage|null} stage
 * @returns {Answer}
 */
function answerOf(output, target, stage) {
  const invalid = /** @type {const} */ ({
    ok: false,
    error: 'provision_response_invalid',
    next: null
  });
  if (output.stdout.length > MAX_OUTPUT) {
    return invalid;
  }
  const frame = jsonObject(output.stdout);
  if (!matches(target, frame)) {
    return invalid;
  }
  if (
    frame.ok === false &&
    output.code !== 0 &&
    frame.stage === stage &&
    FAILURES.has(frame.error)
  ) {
    if (
      frame.error === 'busy' &&
      output.code === 75 &&
      frame.status === 'busy' &&
      frame.next === null
    ) {
      return { ok: false, error: frame.error, next: 'wait' };
    }
    if (
      frame.status === 'restore_pending' &&
      ((frame.error === 'restore_pending' &&
        ['recover', 'wait'].includes(frame.next)) ||
        (frame.error === 'checkpoint_pending' && frame.next === 'wait'))
    ) {
      return { ok: false, error: frame.error, next: frame.next };
    }
    if (
      frame.status === 'incomplete' &&
      frame.next === null &&
      !['restore_pending', 'checkpoint_pending', 'busy'].includes(frame.error)
    ) {
      return { ok: false, error: frame.error, next: null };
    }
    return invalid;
  }
  if (
    output.code !== 0 ||
    frame.ok !== true ||
    frame.stage !== (stage ?? undefined) ||
    !READINESS.includes(frame.isolated) ||
    !READINESS.includes(frame.shared)
  ) {
    return invalid;
  }
  const { isolated, shared, next, status } = frame;
  const expected =
    isolated === 'unverified'
      ? 'verify'
      : isolated === 'needs_login'
        ? 'isolated'
        : shared !== 'ready'
          ? 'shared'
          : null;
  if (
    ((next === expected &&
      status === (next === null ? 'complete' : 'incomplete')) ||
      (stage === 'recover' &&
        status === 'incomplete' &&
        next === 'wait' &&
        shared === 'unverified')) &&
    ((stage !== 'isolated' && stage !== 'verify') || isolated === 'ready') &&
    (stage !== 'shared' || next === null)
  ) {
    return { ok: true, isolated, shared, next };
  }
  return invalid;
}

/** @param {string} dir */
function provisionRecords(dir) {
  /** @param {Target} target */
  const fileOf = (target) =>
    path.join(dir, `${target.slot.toLowerCase()}.json`);

  function read() {
    return fs
      .readdirSync(dir)
      .filter((name) => {
        if (/^[0-9a-f-]{36}\.tmp$/.test(name)) {
          // Every writer holds this same flock. A temporary file found here
          // was left before its writer could rename it into place.
          fs.rmSync(path.join(dir, name), { force: true });
          return false;
        }
        return true;
      })
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const entry = jsonObject(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (
          !entry ||
          typeof entry.slot !== 'string' ||
          !NAME.test(entry.slot) ||
          typeof entry.email !== 'string' ||
          !EMAIL.test(entry.email) ||
          entry.email !== entry.email.toLowerCase() ||
          path.basename(fileOf(entry)) !== name ||
          !ID.test(entry.id) ||
          (entry.mode !== 'add' && entry.mode !== 'relogin') ||
          !OWNER.test(entry.owner) ||
          !ID.test(entry.server_id) ||
          !positivePid(entry.server_pid) ||
          (entry.stage !== null && !RECORD_STAGES.includes(entry.stage)) ||
          (entry.child_pid !== null && !positivePid(entry.child_pid))
        ) {
          throw new Error('Invalid Agy provision record');
        }
        return /** @type {RecordEntry} */ (entry);
      });
  }

  /** @param {RecordEntry} entry */
  function write(entry) {
    const tmp = path.join(dir, `${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, fileOf(entry));
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /**
   * The exclusive flock covers the slot and email lookup and the update as
   * one transaction. It is released on EOF even if the server disappears.
   *
   * @template T
   * @param {() => T} operation
   * @returns {Promise<T>}
   */
  async function locked(operation) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return new Promise((resolve, reject) => {
      const child = spawn(
        'python3',
        ['-I', '-c', CLAIM_LOCK, path.join(dir, '.lock')],
        {
          stdio: ['pipe', 'pipe', 'ignore'],
          shell: false
        }
      );
      let locked = false;
      let stdout = '';
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000);
      child.stdin.on('error', () => {});
      child.once('error', reject);
      child.once('close', () => {
        clearTimeout(timeout);
        if (!locked) {
          reject(new Error('Agy provision record lock unavailable'));
        }
      });
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
        if (!locked && stdout === 'locked\n') {
          locked = true;
          clearTimeout(timeout);
          try {
            resolve(operation());
          } catch (error) {
            reject(error);
          } finally {
            child.stdin.end();
          }
        }
      });
    });
  }

  return {
    readAll: () => (fs.existsSync(dir) ? locked(read) : Promise.resolve([])),
    /** @param {RecordEntry} wanted - @param {(old: RecordEntry) => boolean} canResume */
    claim(wanted, canResume) {
      return locked(() => {
        const old = read().find(
          (entry) =>
            entry.slot.toLowerCase() === wanted.slot.toLowerCase() ||
            entry.email === wanted.email
        );
        if (old && (!sameTarget(old, wanted) || !canResume(old))) {
          return null;
        }
        const entry = old
          ? {
              ...wanted,
              slot: old.slot,
              owner: old.owner,
              stage: old.stage,
              child_pid: null
            }
          : wanted;
        write(entry);
        return entry;
      });
    },
    /** @param {RecordEntry} entry - @param {RecordEntry|null} updated */
    update(entry, updated) {
      return locked(() => {
        const current = read().find((other) => sameTarget(other, entry));
        if (
          !current ||
          current.id !== entry.id ||
          current.server_id !== entry.server_id ||
          current.owner !== entry.owner
        ) {
          throw new Error('Agy provision record owner changed');
        }
        if (updated) {
          write(updated);
        } else {
          fs.unlinkSync(fileOf(current));
        }
      });
    }
  };
}

/**
 * @param {{
 *   dir: string, server_pid: number, processAlive: (pid: number) => boolean,
 *   run: RunCommand, resolveBin: (name: string) => string|null, env: NodeJS.ProcessEnv,
 *   agy: AgyLoginDeps, reserveShared: () => Promise<string|null>,
 *   timeout_ms: number, retain_ms: number
 * }} deps
 */
export function createAgyProvision(deps) {
  const { agy, resolveBin, run } = deps;
  const records = provisionRecords(deps.dir);
  const server_id = randomUUID();
  /** @type {Map<string, Job>} */
  const jobs = new Map();

  /** @param {RequestTarget} target */
  function makeJob(target) {
    /** @type {Job} */
    const job = {
      ...target,
      id: randomUUID(),
      record: null,
      running: false,
      stopped: null,
      state: 'starting',
      error: null,
      result: null,
      revision: 0,
      readiness: { isolated: 'unverified', shared: 'unverified' },
      stage: null,
      action: null,
      authorization: null,
      cancelChild: null,
      sent: false,
      timer: null
    };
    jobs.set(job.id, job);
    return job;
  }

  /** @param {RecordEntry} entry */
  function dead(entry) {
    return (
      entry.server_pid !== deps.server_pid &&
      !deps.processAlive(entry.server_pid) &&
      (entry.child_pid === null || !deps.processAlive(entry.child_pid))
    );
  }

  /** @param {Job} job */
  async function claim(job) {
    if (!job.record) {
      job.record = await records.claim(
        {
          slot: job.slot,
          email: job.email,
          id: job.id,
          mode: job.mode,
          owner: `bdui:${deps.server_pid}:${job.id}`,
          server_id,
          server_pid: deps.server_pid,
          stage: null,
          child_pid: null
        },
        dead
      );
      if (job.record) {
        job.slot = job.record.slot;
      }
    }
    return job.record;
  }

  /** @param {Job} job - @param {RecordEntry|null} updated */
  async function setRecord(job, updated) {
    if (job.record) {
      await records.update(job.record, updated);
      job.record = updated;
    }
  }

  /** @param {Job} job */
  function forgetLater(job) {
    if (!job.record && !job.running && job.timer === null) {
      job.timer = setTimeout(() => jobs.delete(job.id), deps.retain_ms);
      job.timer.unref();
    }
  }

  /** @param {Job} job */
  function clearApproval(job) {
    job.authorization = null;
    job.revision += 1;
  }

  /** @param {Job} job - @param {'cancelled'|'expired'} reason */
  async function stop(job, reason) {
    if (job.state === 'done') {
      return;
    }
    job.stopped = reason;
    clearApproval(job);
    if (job.running) {
      job.action = 'wait';
      job.state = 'verifying';
      job.cancelChild?.();
      return;
    }
    job.running = true;
    job.action = null;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    try {
      if (job.record?.stage === null) {
        await setRecord(job, null);
      }
    } finally {
      job.running = false;
      job.state = reason;
      job.action = job.record ? 'wait' : 'retry';
      job.revision += 1;
      forgetLater(job);
    }
  }

  /** @param {string} bin */
  async function capable(bin) {
    try {
      const answer = await run(bin, ['provision-capabilities', '--json'], {
        timeout_ms: 10_000
      });
      const frame = jsonObject(answer.stdout);
      return (
        answer.code === 0 &&
        frame?.ok === true &&
        frame.capabilities?.provision === true
      );
    } catch {
      return false;
    }
  }

  /** @param {string} bin - @param {Job} job */
  async function readStatus(bin, job) {
    try {
      return answerOf(
        await run(
          bin,
          ['provision-status', job.slot, '--account', job.email, '--json'],
          { timeout_ms: 10_000 }
        ),
        job,
        null
      );
    } catch {
      return /** @type {Answer} */ ({
        ok: false,
        error: 'provision_response_invalid',
        next: null
      });
    }
  }

  /**
   * No authentication bytes are written to the log, command line or record.
   *
   * @param {string} bin - @param {Job} job @param {RecordEntry} entry
   * @param {Stage} stage - @param {boolean} reauth
   */
  async function runStage(bin, job, entry, stage, reauth) {
    const auth = stage === 'isolated' || stage === 'shared';
    const child = spawn(
      'python3',
      [
        '-I',
        '-c',
        EXEC_GATE,
        bin,
        'provision',
        job.slot,
        '--account',
        job.email,
        '--owner',
        entry.owner,
        '--stage',
        stage,
        '--json',
        ...(auth ? ['--ui-fd', '3'] : []),
        ...(reauth ? ['--reauth'] : [])
      ],
      {
        shell: false,
        env: deps.env,
        stdio: ['ignore', 'pipe', 'ignore', auth ? 'pipe' : 'ignore', 'pipe']
      }
    );
    const ui = /** @type {import('node:stream').Duplex|null} */ (
      child.stdio[3]
    );
    const gate = /** @type {import('node:stream').Writable} */ (child.stdio[4]);
    let stdout = '';
    let input = '';
    let framed = false;
    let invalid = false;
    let ended = false;
    job.sent = false;
    const exited = new Promise((resolve) => {
      child.once('error', () => {
        invalid = true;
      });
      child.once('close', (code) => {
        ended = true;
        clearApproval(job);
        job.cancelChild = null;
        resolve(code);
      });
    });
    job.cancelChild = () => {
      // Closing also cancels during provider usage verification, after the
      // producer has stopped reading authorization messages.
      ui?.destroy();
      gate.destroy();
    };
    const badOutput = () => {
      invalid = true;
      clearApproval(job);
      job.cancelChild?.();
    };
    ui?.on('error', badOutput);
    gate.on('error', badOutput);
    child.stdout?.on('data', (chunk) => {
      if (!invalid) {
        stdout += String(chunk);
        if (stdout.length > MAX_OUTPUT) {
          badOutput();
        }
      }
    });
    ui?.on('data', (chunk) => {
      if (invalid || job.stopped) {
        return;
      }
      input += String(chunk);
      if (framed || input.length > MAX_OUTPUT) {
        badOutput();
        return;
      }
      if (!input.includes('\n')) {
        return;
      }
      const url =
        input.indexOf('\n') === input.length - 1 && auth
          ? authorizationUrl(jsonObject(input), job, stage)
          : null;
      input = '';
      framed = true;
      if (!url) {
        badOutput();
        return;
      }
      job.authorization = {
        id: randomUUID(),
        url,
        send(code) {
          if (ui.destroyed || ended) {
            return false;
          }
          ui.write(`${JSON.stringify({ code })}\n`, (error) => {
            if (error) {
              badOutput();
            }
          });
          return true;
        }
      };
      job.revision += 1;
      job.state = 'awaiting_user';
    });
    try {
      if (child.pid === undefined) {
        badOutput();
      } else {
        await setRecord(job, {
          ...entry,
          stage: stage === 'recover' ? entry.stage : stage,
          child_pid: child.pid
        });
        if (job.stopped && stage !== 'recover') {
          job.cancelChild?.();
        } else if (!invalid && !ended) {
          gate.end('1');
        }
      }
    } catch {
      badOutput();
    }
    const code = /** @type {number|null} */ (await exited);
    if (job.record?.child_pid) {
      await setRecord(job, { ...job.record, child_pid: null });
    }
    job.state = 'verifying';
    const answer = answerOf(
      { code, stdout: invalid ? '' : stdout },
      job,
      stage
    );
    return reauth && answer.ok && !job.sent
      ? /** @type {const} */ ({
          ok: false,
          error: 'provision_response_invalid',
          next: null
        })
      : answer;
  }

  /** @param {string} bin - @param {Job} job @param {Stage} stage @param {boolean} [reauth] */
  async function execute(bin, job, stage, reauth = false) {
    const entry = job.record;
    if (!entry) {
      throw new Error('Missing Agy provision record');
    }
    const shared =
      stage === 'shared' || (stage === 'recover' && entry.stage === 'shared');
    job.stage = stage;
    job.state = 'verifying';
    clearApproval(job);
    if (shared && (await deps.reserveShared())) {
      return /** @type {const} */ ({ ok: false, error: 'busy', next: 'wait' });
    }
    try {
      if (job.stopped && stage !== 'recover') {
        return /** @type {const} */ ({
          ok: false,
          error: 'cancelled',
          next: null
        });
      }
      return await runStage(bin, job, entry, stage, reauth);
    } finally {
      if (shared) {
        agy.end();
      }
    }
  }

  /** @param {string} bin - @param {Job} job @param {Answer} answer */
  async function reconcile(bin, job, answer) {
    const entry = job.record;
    // An isolated journal can be hidden by the machine lock. The producer
    // only restores an exact slot/account/original owner and can do that
    // isolated work even while a different slot owns the machine.
    if (
      (entry?.stage === 'isolated' || entry?.stage === 'shared') &&
      !answer.ok &&
      (answer.next === 'recover' ||
        (entry.stage === 'isolated' && answer.next === 'wait'))
    ) {
      const recovered = await execute(bin, job, 'recover');
      if (recovered.ok || recovered.next === 'wait') {
        return recovered;
      }
      return /** @type {const} */ ({
        ok: false,
        error: 'restore_pending',
        next: 'recover'
      });
    }
    return answer;
  }

  /** @param {Job} job - @param {Answer} answer */
  function showReadiness(job, answer) {
    if (answer.ok) {
      job.readiness = { isolated: answer.isolated, shared: answer.shared };
    }
    job.revision += 1;
  }

  /** @param {Job} job - @param {Answer} answer @param {string|null} error */
  async function pause(job, answer, error) {
    showReadiness(job, answer);
    const waiting =
      (!answer.ok && (answer.next !== null || Boolean(job.record?.stage))) ||
      answer.next === 'wait';
    // A valid status or successful own recover confirms no stage of ours
    // remains pending. An unreadable response keeps the recovery record.
    if (job.record && (answer.ok || job.record.stage === null)) {
      await setRecord(job, null);
    }
    job.state = job.stopped ?? (waiting ? 'verifying' : 'failed');
    job.error = error ?? (answer.ok ? null : answer.error);
    job.action = waiting ? 'wait' : 'retry';
  }

  /** @param {Job} job */
  async function complete(job) {
    await setRecord(job, null);
    if (job.stopped) {
      job.state = job.stopped;
      job.action = 'retry';
      return;
    }
    job.result = {
      outcome: job.mode === 'add' ? 'added' : 'updated',
      key: job.slot,
      email: job.email,
      number: job.number
    };
    job.state = 'done';
    job.stage = null;
    job.revision += 1;
    try {
      agy.invalidate();
    } catch {
      // The meter still refreshes its account list on the validated result.
    }
  }

  /**
   * @param {Job} job
   * @param {AuthStage|null} [reauth]
   * @param {boolean} [recovery_only]
   */
  async function advance(job, reauth = null, recovery_only = false) {
    try {
      const bin = resolveBin('agy-auth');
      if (!bin || !(await capable(bin))) {
        await pause(
          job,
          {
            ok: false,
            error: 'provision_unsupported',
            next: job.record?.stage ? 'wait' : null
          },
          null
        );
        return;
      }
      if (!(await claim(job))) {
        await pause(
          job,
          { ok: false, error: 'provision_in_use', next: 'wait' },
          null
        );
        return;
      }
      let state = await reconcile(bin, job, await readStatus(bin, job));
      showReadiness(job, state);
      if (job.stopped || recovery_only || !state.ok || state.next === 'wait') {
        await pause(job, state, null);
        return;
      }
      if (job.record?.stage) {
        await setRecord(job, { ...job.record, stage: null });
      }
      if (job.stopped) {
        await pause(job, state, null);
        return;
      }
      if (state.next === null && job.mode === 'relogin' && !reauth) {
        job.action = 'choose';
        return;
      }
      if (reauth && state.next !== null) {
        await pause(job, state, 'provision_stalled');
        return;
      }
      /** @type {Set<Stage>} */
      const seen = new Set();
      /** @type {Stage|'wait'|null} */
      let next = reauth ?? state.next;
      while (next === 'verify' || next === 'isolated' || next === 'shared') {
        if (seen.has(next)) {
          await pause(job, state, 'provision_stalled');
          return;
        }
        seen.add(next);
        const previous = next;
        const answer = await execute(bin, job, next, reauth === next);
        if (job.stopped || !answer.ok) {
          const observed = await reconcile(
            bin,
            job,
            await readStatus(bin, job)
          );
          await pause(job, observed, answer.ok ? null : answer.error);
          return;
        }
        showReadiness(job, answer);
        state = answer;
        next = answer.next;
        if (reauth === previous && next !== null) {
          await pause(job, state, 'provision_stalled');
          return;
        }
        if (job.record?.stage) {
          await setRecord(job, { ...job.record, stage: null });
        }
      }
      if (state.next === null) {
        await complete(job);
      } else {
        await pause(job, state, null);
      }
    } catch {
      job.state = job.stopped ?? 'failed';
      job.error = 'provision_record_unavailable';
      job.action = 'retry';
    } finally {
      job.running = false;
      job.stage = null;
      clearApproval(job);
      if (job.action !== 'choose' && job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      forgetLater(job);
    }
  }

  /** @param {Job} job - @param {AuthStage|null} [reauth] @param {boolean} [recovery_only] */
  function launch(job, reauth = null, recovery_only = false) {
    if (job.timer) {
      clearTimeout(job.timer);
    }
    job.running = true;
    job.stopped = null;
    job.state = 'starting';
    job.action = null;
    job.error = null;
    job.result = null;
    clearApproval(job);
    job.timer = setTimeout(() => {
      job.timer = null;
      void stop(job, 'expired').catch(() => {});
    }, deps.timeout_ms);
    job.timer.unref();
    return advance(job, reauth, recovery_only);
  }

  return {
    /** @param {RequestTarget} target */
    start(target) {
      if (!NAME.test(target.slot) || !EMAIL.test(target.email)) {
        return /** @type {const} */ ({ ok: false, error: 'account_not_found' });
      }
      const active = [...jobs.values()].find(
        (job) => sameTarget(job, target) && (job.running || job.record !== null)
      );
      if (active) {
        return /** @type {const} */ ({
          ok: false,
          error: 'login_in_flight',
          login_id: active.id
        });
      }
      const job = makeJob(target);
      void launch(job);
      return /** @type {const} */ ({ ok: true, login_id: job.id });
    },
    /** @param {string} id */
    status(id) {
      const job = jobs.get(id);
      if (!job) {
        return null;
      }
      return {
        ok: /** @type {const} */ (true),
        login_id: id,
        provider: /** @type {const} */ ('agy'),
        mode: job.mode,
        number: job.number,
        phase: /** @type {const} */ ('account'),
        state: job.state,
        result: job.result,
        error: job.error,
        message: null,
        logged_in_email: null,
        url: job.authorization?.url ?? null,
        user_code: null,
        needs_code: job.authorization !== null && !job.sent,
        preparation: {
          slot: job.slot,
          email: job.email,
          ...job.readiness,
          stage: job.stage,
          action: job.action,
          authorization_id: job.authorization?.id ?? null,
          revision: job.revision,
          running: job.running
        }
      };
    },
    /** @param {string} id - @param {unknown} raw_code @param {unknown} authorization_id */
    submitCode(id, raw_code, authorization_id) {
      const job = jobs.get(id);
      if (!job) {
        return null;
      }
      if (!job.authorization || authorization_id !== job.authorization.id) {
        return /** @type {const} */ ({
          ok: false,
          error: 'stale_authorization'
        });
      }
      if (job.sent || job.stopped || job.state !== 'awaiting_user') {
        return /** @type {const} */ ({ ok: false, error: 'not_awaiting_code' });
      }
      const code = typeof raw_code === 'string' ? raw_code.trim() : '';
      if (!/^[!-~]{1,512}$/.test(code)) {
        return /** @type {const} */ ({ ok: false, error: 'invalid_code' });
      }
      job.sent = true;
      const sent = job.authorization.send(code);
      clearApproval(job);
      job.state = 'verifying';
      return sent
        ? /** @type {const} */ ({ ok: true, state: job.state })
        : /** @type {const} */ ({ ok: false, error: 'code_send_failed' });
    },
    /** @param {string} id - @param {unknown} action @param {unknown} revision */
    resume(id, action, revision) {
      const job = jobs.get(id);
      if (!job) {
        return /** @type {const} */ ({ ok: false, error: 'login_not_found' });
      }
      if (job.running || job.revision !== revision || job.action === null) {
        return /** @type {const} */ ({
          ok: false,
          error: 'stale_authorization'
        });
      }
      if (
        job.action === 'choose' &&
        (action === 'isolated' || action === 'shared')
      ) {
        void launch(job, action);
      } else if (job.action !== 'choose' && action === 'retry') {
        void launch(job);
      } else {
        return /** @type {const} */ ({
          ok: false,
          error: 'stale_authorization'
        });
      }
      return /** @type {const} */ ({ ok: true, login_id: id });
    },
    /** @param {string} id */
    async cancel(id) {
      const job = jobs.get(id);
      if (!job) {
        return null;
      }
      try {
        await stop(job, 'cancelled');
        return /** @type {const} */ ({
          ok: true,
          state: job.state,
          error: job.error
        });
      } catch {
        return /** @type {const} */ ({
          ok: false,
          error: 'provision_record_unavailable'
        });
      }
    },
    async recoverStale() {
      const entries = await records.readAll().catch(() => []);
      for (const entry of entries.filter(dead)) {
        const job = makeJob({
          slot: entry.slot,
          email: entry.email,
          number: null,
          mode: entry.mode
        });
        await launch(job, null, true);
      }
    }
  };
}
