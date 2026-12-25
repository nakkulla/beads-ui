import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { observeDeployLock } from './deploy-lock.js';
import {
  createProcessController,
  inspectProcess,
  processGroupAlive
} from './process-controller.js';

export const TERM_GRACE_MS = 25_000;
export const KILL_GRACE_MS = 5_000;

/**
 * A surviving member observed before TERM can still prove ownership after
 * the script leader exits. A bare group number cannot authorize KILL.
 *
 * @param {number} pgid
 * @param {boolean} [strict] - Throw when the processes cannot be listed, for a
 * caller to whom an empty list proves that nothing is left.
 */
export function groupMembers(pgid, strict = false) {
  /** @type {Array<{pid: number, started_at: number}>} */
  const members = [];
  try {
    const list = execFileSync(
      'ps',
      ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart='],
      {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C' },
        timeout: 1000
      }
    );
    for (const line of list.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (
        match &&
        Number(match[2]) === pgid &&
        Number(match[1]) !== pgid &&
        !match[3].startsWith('Z')
      ) {
        members.push({
          pid: Number(match[1]),
          started_at: Date.parse(match[4])
        });
      }
    }
  } catch (err) {
    if (strict) {
      throw err;
    }
    // No additional witness. The leader can still authorize signals.
  }
  return members;
}

/**
 * @param {{child: import('node:child_process').ChildProcess, kind: 'verify'|'deploy', script_start: number, timeout_ms: number, repo: string, term_grace_ms?: number, sinceSeatWait?: () => number|null, verificationGroup?:()=>number|null, outputBytes?:()=>number, settle: (code: number|null, signal: NodeJS.Signals|null, timed_out: boolean, cleanup_unconfirmed: boolean) => void}} input
 */
export function watchProgress(input) {
  const { child, timeout_ms, settle } = input;
  const controller = createProcessController({ start_tolerance_ms: 0 });
  const pgid = child.pid;
  let deadline = input.script_start + timeout_ms;
  const capture = pgid ? controller.capture(pgid) : null;
  const identity = capture?.ok ? capture.identity : null;
  const stream = /** @type {import('node:stream').Readable|null} */ (
    child.stdio[3]
  );
  let sequence = 0;
  let line = '';
  let lock_seen = false;
  let paused = false;
  let timed_out = false;
  let cancelled = false;
  let settled = false;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  /** @type {(() => void)|undefined} */
  let stopObserving;
  /** @type {{code:number|null, signal:NodeJS.Signals|null}|null} */
  let result = null;
  /** @type {ReturnType<typeof groupMembers>} */
  let members = [];
  let bytes = input.outputBytes?.();
  /** @type {number|null} */
  let leased = null;
  /** @type {import('./process-controller.js').ProcessIdentity|null} */
  let owner = null;
  /** @type {ReturnType<typeof groupMembers>} */
  let witnesses = [];

  function captureLease() {
    if (owner || !pgid || !input.verificationGroup) {
      return;
    }
    leased ??= input.verificationGroup();
    if (!leased) {
      return;
    }
    const observed = controller.capture(leased);
    if (!observed.ok || result) {
      return;
    }
    try {
      // The run file locates a group. Only the launcher's live child owns it.
      const parent = execFileSync('ps', ['-o', 'ppid=', '-p', String(leased)], {
        encoding: 'utf8',
        timeout: 1000
      });
      if (
        Number(parent) === pgid &&
        controller.probe(observed.identity).state === 'owned'
      ) {
        owner = observed.identity;
        witnesses = groupMembers(leased);
      }
    } catch {
      // Unknown ownership leaves cleanup unconfirmed.
    }
  }

  function releaseObserver() {
    stopObserving?.();
    stopObserving = undefined;
    if (paused) {
      paused = false;
      deadline = performance.now() + timeout_ms;
      arm();
    }
  }

  /** @param {boolean} unconfirmed */
  function finish(unconfirmed) {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    releaseObserver();
    stream?.destroy();
    if (unconfirmed) {
      child.unref();
    }
    settle(
      result?.code ?? null,
      result?.signal ?? null,
      timed_out,
      unconfirmed
    );
  }

  /** @param {NodeJS.Signals} signal
   * @param {typeof identity} [leader]
   * @param {typeof members} [observed_members]
   */
  function signalGroup(signal, leader = identity, observed_members = members) {
    if (!leader) {
      return;
    }
    const sent = controller.signal(leader, signal);
    if (sent.ok || sent.reason !== 'leader_gone_group_alive') {
      return;
    }
    for (const member of observed_members) {
      const observed = inspectProcess(member.pid);
      if (
        observed.alive &&
        observed.pgid === leader.pgid &&
        observed.started_at === member.started_at
      ) {
        try {
          process.kill(-leader.pgid, signal);
        } catch {
          // Group disappearance is decided by the next independent probe.
        }
        return;
      }
    }
  }

  function gone() {
    captureLease();
    return (
      (!pgid || processGroupAlive(pgid) === false) &&
      (!leased || processGroupAlive(leased) === false)
    );
  }

  /**
   * @param {number} until
   * @param {boolean} forced
   */
  function awaitCleanup(until, forced) {
    if (settled) {
      return;
    }
    if (result && gone()) {
      finish(false);
      return;
    }
    if (performance.now() >= until) {
      if (forced) {
        finish(true);
        return;
      }
      captureLease();
      if (owner) {
        signalGroup('SIGKILL', owner, witnesses);
      } else {
        signalGroup('SIGKILL');
      }
      awaitCleanup(performance.now() + KILL_GRACE_MS, true);
      return;
    }
    timer = setTimeout(
      () => awaitCleanup(until, forced),
      Math.min(100, until - performance.now())
    );
  }

  function terminate() {
    clearTimeout(timer);
    releaseObserver();
    captureLease();
    const until =
      performance.now() +
      Math.min(TERM_GRACE_MS, input.term_grace_ms ?? TERM_GRACE_MS);
    if (identity && controller.probe(identity).state === 'owned') {
      members = groupMembers(identity.pgid);
    }
    if (input.verificationGroup && !result) {
      // The host forwards TERM into the separate session it started.
      child.kill('SIGTERM');
    } else {
      signalGroup('SIGTERM');
    }
    awaitCleanup(until, false);
  }

  function expire() {
    if (timed_out || cancelled || settled) {
      return;
    }
    timed_out = true;
    terminate();
  }

  /**
   * A user cancel ends the same group a timeout would, but only while the
   * script is still running: an exit already observed wins the race.
   *
   * @returns {boolean} true when this call started the termination.
   */
  function cancel() {
    if (timed_out || cancelled || settled || result) {
      return false;
    }
    cancelled = true;
    terminate();
    return true;
  }

  /**
   * Waiting for a host seat is neither progress nor silence. Look for it only
   * once the limit has passed, then count from the start of the check.
   */
  function silent() {
    const now = performance.now();
    const current = input.outputBytes?.();
    if (current !== bytes) {
      bytes = current;
      deadline = now + timeout_ms;
    }
    if (now < deadline) {
      return false;
    }
    const waited = input.sinceSeatWait?.() ?? null;
    if (waited !== null) {
      deadline = Math.max(deadline, now - waited + timeout_ms);
    }
    return now >= deadline;
  }

  function arm() {
    clearTimeout(timer);
    if (settled || paused || timed_out || cancelled) {
      return;
    }
    if (silent()) {
      expire();
    } else {
      const remaining = deadline - performance.now();
      timer = setTimeout(
        arm,
        Math.min(
          input.outputBytes ? 1000 : 2_147_483_647,
          Math.max(0, Math.ceil(remaining))
        )
      );
    }
  }

  /** @param {string} value */
  function accept(value) {
    if (settled || timed_out || cancelled || result) {
      return;
    }
    if (!paused && silent()) {
      expire();
      return;
    }
    if (
      value === 'lock-wait' &&
      input.kind === 'deploy' &&
      !lock_seen &&
      sequence === 0
    ) {
      lock_seen = true;
      stopObserving = observeDeployLock(input.repo, (busy) => {
        if (!busy) {
          releaseObserver();
        } else if (!timed_out && !settled && performance.now() < deadline) {
          paused = true;
          clearTimeout(timer);
        }
      });
      return;
    }
    if (!/^[1-9][0-9]{0,15}$/.test(value)) {
      return;
    }
    const next = Number(value);
    if (
      !Number.isSafeInteger(next) ||
      next <= sequence ||
      (sequence === 0 && next !== 1)
    ) {
      return;
    }
    sequence = next;
    releaseObserver();
    deadline = performance.now() + timeout_ms;
    arm();
  }

  stream?.on('data', (/** @type {Buffer} */ bytes) => {
    for (const byte of bytes) {
      if (byte === 10) {
        accept(line);
        line = '';
      } else if (line.length <= 16) {
        // Keep one extra byte as an overflow sentinel through the newline.
        line += String.fromCharCode(byte);
      }
    }
  });
  stream?.once('error', releaseObserver);
  stream?.once('close', releaseObserver);

  /**
   * @param {number|null} code
   * @param {NodeJS.Signals|null} signal
   */
  function exited(code, signal) {
    result = { code, signal };
    // The timer can run after an exit callback for an already expired budget.
    // Only expiration requires the entire group to disappear.
    if (!timed_out && !cancelled && !paused && silent()) {
      expire();
    } else if (!timed_out && !cancelled && input.verificationGroup && !gone()) {
      finish(true);
    } else if ((!timed_out && !cancelled) || gone()) {
      finish(false);
    }
  }
  arm();
  return { script_identity: identity, exited, cancel };
}
