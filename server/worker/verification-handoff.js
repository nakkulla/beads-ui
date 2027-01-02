/**
 * A foreground command remains blocked until the scheduler reserves its
 * return. The session, its lane and its runner claim are never replaced.
 *
 * @import { VerificationQueue } from './verification-queue.js'
 * @typedef {{pid:number,pgid:number,started_at:number}} Identity
 * @typedef {Identity & {ppid:number}} ProcessRow
 * @typedef {{bead_id:string,attempt_id:string,phase:string,at_ms:number}} Handoff
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { hubAttemptDirectory, readHubRecord } from './hub-attempt.js';
import { inspectProcess } from './process-controller.js';
import { workspaceStateDir } from './state-paths.js';
import { publishCheck } from './verification-display.js';
import {
  createVerificationQueue,
  digest,
  privateBytes,
  privateRecord,
  savePrivate
} from './verification-queue.js';
import { descendantPids, sessionServices } from './worker-session.js';

const execute = promisify(execFile);
const HANDOFF_RECORDS = ['.done', '.decision', '.resume'];

/**
 * Re-read the actor on the actual checkout immediately before a new
 * verification or return. This path never acquires or releases a claim.
 *
 * @param {any} request
 * @param {string} control
 */
export async function workerVerificationOwner(request, control) {
  const row = privateRecord(control);
  if (
    !row ||
    row.version !== 1 ||
    !row.root_dir ||
    !row.claim_actor ||
    !row.active ||
    row.paused ||
    row.cancelled ||
    !row.authorized ||
    !row.owner_verified ||
    !row.decision_ref ||
    !row.slot ||
    row.phase !== 'work' ||
    (row.attempt_id !== request.attempt_id &&
      !(
        request.worker_round && row.original_attempt_id === request.attempt_id
      )) ||
    row.bead_id !== request.bead_id ||
    row.worktree !== request.worktree ||
    control !==
      path.join(
        hubAttemptDirectory(row.root_dir, row.attempt_id),
        'control.json'
      )
  ) {
    return false;
  }
  const { createBdMetadata } = await import('./bd-metadata.js');
  const issue = await createBdMetadata({ cwd: row.root_dir }).readIssue(
    row.bead_id
  );
  const latest = privateRecord(control);
  return (
    issue.id === row.bead_id &&
    issue.status === 'in_progress' &&
    issue.assignee === row.claim_actor &&
    latest?.phase === 'work' &&
    latest.root_dir === row.root_dir &&
    latest.attempt_id === row.attempt_id &&
    latest.original_attempt_id === row.original_attempt_id &&
    latest.bead_id === row.bead_id &&
    latest.worktree === row.worktree &&
    latest.session_id === row.session_id &&
    latest.active &&
    !latest.paused &&
    !latest.cancelled &&
    latest.owner_verified &&
    latest.authorized &&
    latest.slot === row.slot &&
    latest.claim_actor === row.claim_actor &&
    latest.decision_ref === row.decision_ref
  );
}

/**
 * A standing service counts only while it and everything below it are listed.
 *
 * @param {ProcessRow} row
 * @param {ProcessRow[]} list
 * @param {number[][]} services
 */
function standingService(row, list, services) {
  const group = new Set([row.pid, ...descendantPids(row.pid, list)]);
  return list
    .filter((member) => group.has(member.pid))
    .every((member) =>
      services.some(
        ([pid, start]) =>
          pid === member.pid &&
          Math.trunc(start / 1000000) * 1000 === member.started_at
      )
    );
}

/**
 * @param {Identity} owner
 * @param {Identity} wrapper
 * @param {ProcessRow[]} list
 * @param {number[][]} services
 */
export function startedNewTask(owner, wrapper, list, services) {
  return list.some(
    (row) =>
      row.ppid === owner.pid &&
      row.pid !== wrapper.pid &&
      !standingService(row, list, services)
  );
}

/**
 * @param {Identity} owner
 * @param {Identity} wrapper
 * @param {ProcessRow[]} list
 * @param {number[][]} [services]
 */
export function exclusiveVerification(owner, wrapper, list, services = []) {
  const by_pid = new Map(list.map((row) => [row.pid, row]));
  /** @param {Identity} expected */
  function matches(expected) {
    const row = by_pid.get(expected.pid);
    return (
      row &&
      row.pgid === expected.pgid &&
      row.started_at === expected.started_at
    );
  }
  if (!matches(owner) || !matches(wrapper) || owner.pid === wrapper.pid) {
    return false;
  }
  let cursor = wrapper.pid;
  const seen = new Set();
  while (cursor !== owner.pid) {
    const row = by_pid.get(cursor);
    if (
      !row ||
      seen.has(cursor) ||
      list.some(
        (other) =>
          other.ppid === row.ppid &&
          other.pid !== cursor &&
          !standingService(other, list, services)
      )
    ) {
      return false;
    }
    seen.add(cursor);
    cursor = row.ppid;
  }
  return true;
}

/**
 * @param {Set<string>} claimed
 * @param {Handoff[]} handoffs
 * @param {number} limit
 */
export function verificationSlots(claimed, handoffs, limit) {
  const occupied = new Set(claimed);
  /** @type {string[]} */
  const resume = [];
  for (const handoff of handoffs) {
    occupied.delete(handoff.bead_id);
  }
  for (const row of [...handoffs].sort((a, b) => a.at_ms - b.at_ms)) {
    if (row.phase === 'return' && occupied.size < limit) {
      occupied.add(row.bead_id);
      resume.push(row.attempt_id);
    }
  }
  return {
    occupied,
    resume,
    hold:
      handoffs.filter((row) => row.phase !== 'push').length - resume.length >=
      limit
  };
}

/** @param {VerificationQueue} host
 * @param {string} id
 */
function offerPath(host, id) {
  return path.join(host.directory, 'attempt-' + digest(id));
}

/**
 * A Worker checkout of an earlier release names no separate journal.
 *
 * @param {any} offer
 * @returns {string}
 */
function journalOf(offer) {
  return offer.journal ?? offer.file;
}

/** @param {Record<string,any>} attempts */
export function hasVerificationOffer(attempts) {
  const host = createVerificationQueue();
  return (
    fs.existsSync(host.directory) &&
    Object.values(attempts).some((attempt) => {
      if (
        !attempt.attempt_id ||
        !fs.existsSync(offerPath(host, attempt.attempt_id))
      ) {
        return false;
      }
      try {
        const offer = boundOffer(host, attempt.attempt_id);
        if (!offer) {
          return false;
        }
        const resumed = privateRecord(offer.journal + '.resume');
        if (attempt.continuity && resumed?.phase === 'push') {
          const live = inspectProcess(offer.wrapper.pid);
          if (
            live.ok &&
            (!live.alive || live.started_at !== offer.wrapper.started_at)
          ) {
            return false;
          }
        }
        return (
          !resumed || (resumed.phase === 'push' && attempt.status === 'running')
        );
      } catch {
        return false;
      }
    })
  );
}

/**
 * @param {VerificationQueue} host
 * @param {any} request
 * @param {any} status
 * @param {string} file
 */
export function offerVerification(host, request, status, file) {
  const id = process.env.BDUI_ATTEMPT_ID;
  const repo = process.env.WORKFLOW_REPO_ROOT;
  if (
    !id ||
    !repo ||
    request.attempt_id !== id ||
    request.owner !== id ||
    request.bead_id !== process.env.WORKFLOW_BEAD_ID ||
    request.handoff !== true
  ) {
    return null;
  }
  assertNoRestoredClose(repo, id);
  const process_info = inspectProcess(process.pid);
  if (!process_info.ok || !process_info.alive) {
    return null;
  }
  const base = offerPath(host, id);
  const existing = privateRecord(base);
  if (existing && !privateRecord(journalOf(existing) + '.resume')) {
    const previous = inspectProcess(existing.wrapper.pid);
    const gone =
      previous.ok &&
      (!previous.alive || previous.started_at !== existing.wrapper.started_at);
    if (
      !gone ||
      status.state !== 'waiting' ||
      status.child_live ||
      existing.ticket !== status.ticket ||
      existing.attempt_id !== id ||
      existing.bead_id !== request.bead_id ||
      existing.worktree !== request.worktree
    ) {
      throw new Error('verification already handed off');
    }
  }
  // A returned check runs again under the same receipt. The handoff of its
  // earlier run is over and must not answer for this one.
  const journal = HANDOFF_RECORDS.some((end) => privateRecord(file + end))
    ? file + '.' + randomUUID()
    : file;
  const offer = {
    file,
    journal,
    repo,
    attempt_id: id,
    bead_id: request.bead_id,
    worktree: request.worktree,
    candidate: request.candidate,
    ticket: status.ticket,
    generation: status.generation,
    remaining: request.turn ? 'push' : 'implementation',
    binding: digest(privateRecord(file)),
    wrapper: {
      pid: process.pid,
      started_at: process_info.started_at,
      pgid: process_info.pgid
    }
  };
  const publishing = base + '.publishing';
  if (!savePrivate(publishing, offer.wrapper, true)) {
    // A publisher that died mid-write would otherwise fence every later check.
    const holder = privateRecord(publishing);
    const live = holder && inspectProcess(holder.pid);
    if (
      live &&
      (!live.ok || (live.alive && live.started_at === holder.started_at))
    ) {
      throw new Error('verification offer busy');
    }
    fs.rmSync(publishing, { force: true });
    if (!savePrivate(publishing, offer.wrapper, true)) {
      throw new Error('verification offer busy');
    }
  }
  try {
    assertNoRestoredClose(repo, id);
    savePrivate(base, offer);
  } finally {
    fs.unlinkSync(publishing);
  }
  return {
    /** @param {number} exit */
    async finish(exit) {
      const done = { ticket: status.ticket, exit, at_ms: Date.now() };
      savePrivate(journal + '.done', done);
      // The one atomic decision also covers a scheduler racing check exit.
      if (savePrivate(journal + '.decision', { accepted: false }, true)) {
        savePrivate(journal + '.resume', done);
        return;
      }
      while (!privateRecord(journal + '.resume')) {
        await delay(500);
      }
      const resumed = privateRecord(journal + '.resume');
      if (
        !['implementation', 'push'].includes(resumed?.phase) ||
        resumed.ticket !== status.ticket ||
        resumed.binding !== offer.binding
      ) {
        throw new Error('verification return owner lost');
      }
    }
  };
}

/**
 * A close publishes its index before the last verification read. An offer
 * announces the short publication interval before looking for that index.
 * Either ordering therefore has a reader that sees the other writer.
 *
 * @param {string} repo
 * @param {string} id
 */
function assertNoRestoredClose(repo, id) {
  const control = process.env.BDUI_SESSION_CONTROL;
  const root = control ? privateRecord(control)?.root_dir : repo;
  const dir = hubAttemptDirectory(root, id);
  if (
    (control && path.join(dir, 'control.json') !== control) ||
    privateRecord(
      path.join(workspaceStateDir(root), 'restored-pending', path.basename(dir))
    ) ||
    privateRecord(path.join(dir, 'restored-close.json'))?.state === 'pending'
  ) {
    throw new Error('restored close pending');
  }
}

/**
 * @typedef {{state:'none'|'ended'|'push'|'active'|'unknown', fingerprint:string, candidate?:string, head?:string, remote?:string}} RestoredVerification
 */

/** @param {string} base
 * @param {string} value
 */
function generatedPath(base, value) {
  return (
    typeof value === 'string' &&
    value.startsWith(base) &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(
      value.slice(base.length)
    )
  );
}

/**
 * A shared consumer never ran the command. Its confirmed link names the
 * receipt that actually owns the capture and the successful exit.
 *
 * @param {VerificationQueue} host
 * @param {any} offer
 * @param {any} status
 */
async function restoredExit(host, offer, status) {
  const name = offer.file.slice(0, -5);
  const link = privateRecord(name + '.link');
  let execution = offer;
  if (link) {
    if (
      offer.request.turn ||
      !offer.record.shared ||
      status.state !== 'paused' ||
      status.reason !== 'yielded' ||
      link.consumer !== offer.binding ||
      link.ticket !== offer.ticket ||
      !link.inputs ||
      link.inputs !== offer.record.environment ||
      !isDeepStrictEqual(link, privateRecord(name + '.link.confirmed')) ||
      path.dirname(link.source) !== host.directory ||
      !/^[0-9a-f]{64}\.json$/u.test(path.basename(link.source))
    ) {
      return null;
    }
    const record = privateRecord(link.source);
    const source = record?.request;
    if (
      !source ||
      source.obligation !== 'shared-execution' ||
      source.turn ||
      source.stage !== offer.request.stage ||
      source.kind !== 'test' ||
      source.scope !== 'full' ||
      source.candidate !== offer.candidate ||
      record.environment !== link.inputs ||
      link.source !==
        path.join(host.directory, digest(source.request_id) + '.json') ||
      digest(source) !== link.execution
    ) {
      return null;
    }
    execution = {
      file: link.source,
      request: source,
      record,
      binding: digest(record)
    };
    status = await host.call('status', source);
  } else if (offer.record.shared) {
    return null;
  }
  const { record, file, request } = execution;
  const prefix = file.slice(0, -5);
  if (
    !generatedPath(prefix + '-', record.output) ||
    record.host !== host.path ||
    !isDeepStrictEqual(privateRecord(prefix + '.request'), request) ||
    !Number.isSafeInteger(status.started_ms) ||
    status.started_ms < status.accepted_ms ||
    !Number.isSafeInteger(status.finished_ms) ||
    status.finished_ms < status.started_ms ||
    !confirmedExit(execution, status)
  ) {
    return null;
  }
  const exit = privateRecord(record.output + '.exit');
  if (
    !exit ||
    exit.tool_void ||
    exit.content_kept === false ||
    exit.stopped ||
    exit.binding !== execution.binding ||
    exit.exit !== 0
  ) {
    return null;
  }
  return {
    link,
    binding: execution.binding,
    exit,
    ticket: status.ticket,
    generation: status.generation,
    accepted: status.accepted_ms,
    finished: status.finished_ms,
    confirmed: status.confirmed_ms
  };
}

/**
 * Inspect only the latest handoff of this attempt. Never reconcile, claim,
 * cancel or mark a result as confirmed while considering a restored pane.
 *
 * @param {string} workspace
 * @param {import('./queue-store.js').Attempt} attempt
 * @param {string} worktree
 * @returns {Promise<RestoredVerification>}
 */
export async function restoredVerification(workspace, attempt, worktree) {
  const host = createVerificationQueue();
  const id = attempt.attempt_id;
  const base = offerPath(host, id);
  const unknown = /** @type {const} */ ({ state: 'unknown', fingerprint: '' });
  const active = /** @type {const} */ ({ state: 'active', fingerprint: '' });
  try {
    // O_NOFOLLOW on a receipt protects only its last path component.
    for (
      let parent = host.directory;
      parent !== path.resolve(host.home);
      parent = path.dirname(parent)
    ) {
      if (!path.isAbsolute(parent) || parent === path.dirname(parent)) {
        return unknown;
      }
      const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (
        stat &&
        (!stat.isDirectory() ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o022) !== 0 ||
          (parent === host.directory && (stat.mode & 0o7777) !== 0o700))
      ) {
        return unknown;
      }
    }
    if (privateRecord(base + '.publishing')) {
      return active;
    }
    const raw = privateRecord(base);
    if (!raw) {
      return { state: 'none', fingerprint: digest(null) };
    }
    if (
      raw.repo !== attempt.repo ||
      raw.bead_id !== attempt.bead_id ||
      raw.worktree !== worktree ||
      path.dirname(raw.file) !== host.directory ||
      !/^[0-9a-f]{64}(?:-[1-9]\d*)?(?:-fence-[1-9]\d*)?\.json$/u.test(
        path.basename(raw.file)
      ) ||
      !Number.isSafeInteger(raw.generation) ||
      raw.generation < 1 ||
      !Number.isSafeInteger(raw.wrapper.pid) ||
      raw.wrapper.pid <= 1 ||
      !Number.isSafeInteger(raw.wrapper.pgid) ||
      raw.wrapper.pgid <= 0 ||
      !Number.isSafeInteger(raw.wrapper.started_at) ||
      raw.wrapper.started_at <= 0
    ) {
      return unknown;
    }
    const offer = boundOffer(host, id);
    if (
      !offer ||
      !isDeepStrictEqual(raw, privateRecord(base)) ||
      (offer.journal !== offer.file &&
        !generatedPath(offer.file + '.', offer.journal))
    ) {
      return unknown;
    }
    const { request, record, journal, ticket, binding } = offer;
    const { turn } = request;
    const folder = hubAttemptDirectory(workspace, id);
    if (
      request.version !== 1 ||
      request.workspace !== 'beads-ui' ||
      request.route !== 'check' ||
      request.handoff !== true ||
      typeof request.request_id !== 'string' ||
      !request.request_id ||
      record.host !== host.path ||
      (record.worker_control &&
        record.worker_control !== path.join(folder, 'control.json')) ||
      offer.remaining !== (turn ? 'push' : 'implementation') ||
      (turn &&
        (turn.owner !== id ||
          turn.version !== 1 ||
          !turn.request_id ||
          !Array.isArray(turn.paths) ||
          !turn.paths.length ||
          !Number.isSafeInteger(turn.fence) ||
          turn.fence < 1 ||
          turn.candidate !== request.candidate ||
          turn.base_sha !== request.base_sha ||
          request.branch !== attempt.target_base ||
          !request.remote ||
          !attempt.quickfix_lane ||
          !/^[0-9a-f]{40}$/u.test(turn.head)))
    ) {
      return unknown;
    }
    const decision = privateRecord(journal + '.decision');
    const done = privateRecord(journal + '.done');
    const resume = privateRecord(journal + '.resume');
    const status = await host.call('status', request);
    if (status.ticket !== ticket || status.generation !== offer.generation) {
      return unknown;
    }
    if (
      status.child_live !== false ||
      status.runner_active ||
      status.cancelled ||
      ['waiting', 'ready', 'running'].includes(status.state) ||
      !done ||
      !resume
    ) {
      return active;
    }
    if (
      done.ticket !== ticket ||
      done.exit !== 0 ||
      status.accepted_ms < (attempt.started_at ?? Infinity) ||
      !Number.isSafeInteger(done.at_ms) ||
      done.at_ms < status.accepted_ms ||
      done.at_ms > (attempt.finished_at ?? 0)
    ) {
      return unknown;
    }
    if (decision?.accepted === true) {
      const owner = ownerOf(workspace, attempt);
      if (
        !owner ||
        !isDeepStrictEqual(decision.owner, owner) ||
        decision.ticket !== ticket ||
        decision.binding !== binding ||
        resume.ticket !== ticket ||
        resume.binding !== binding ||
        !Number.isSafeInteger(resume.at_ms) ||
        resume.at_ms < done.at_ms ||
        resume.at_ms > (attempt.finished_at ?? 0) ||
        !['implementation', 'push'].includes(resume.phase) ||
        (resume.phase === 'push' && !turn)
      ) {
        return unknown;
      }
    } else if (
      !isDeepStrictEqual(decision, { accepted: false }) ||
      !isDeepStrictEqual(done, resume)
    ) {
      return unknown;
    }
    const exit = await restoredExit(host, offer, status);
    if (!exit || exit.confirmed > done.at_ms) {
      return unknown;
    }
    let landing;
    if (turn) {
      const result = await host.call('status', turn);
      if (
        result.cancelled ||
        result.fence !== turn.fence ||
        result.child_live !== false ||
        result.state !== 'landed' ||
        result.write_sha !== turn.head
      ) {
        return active;
      }
      landing = {
        ticket: result.ticket,
        fence: result.fence,
        head: result.write_sha
      };
    }
    if (
      privateRecord(base + '.publishing') ||
      !isDeepStrictEqual(raw, privateRecord(base)) ||
      digest(privateRecord(offer.file)) !== binding ||
      !isDeepStrictEqual(done, privateRecord(journal + '.done')) ||
      !isDeepStrictEqual(decision, privateRecord(journal + '.decision')) ||
      !isDeepStrictEqual(resume, privateRecord(journal + '.resume'))
    ) {
      return unknown;
    }
    return {
      state: turn ? 'push' : 'ended',
      candidate: request.candidate,
      head: turn?.head,
      remote: request.remote,
      fingerprint: digest({ raw, decision, done, resume, exit, landing })
    };
  } catch {
    return unknown;
  }
}

/** @returns {Promise<ProcessRow[]>} */
async function processes() {
  const { stdout } = await execute(
    '/bin/ps',
    ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='],
    {
      env: { LC_ALL: 'C' },
      maxBuffer: 8 * 1024 * 1024,
      timeout: 3000
    }
  );
  return stdout.split('\n').flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    return !found || found[4].startsWith('Z')
      ? []
      : [
          {
            pid: Number(found[1]),
            ppid: Number(found[2]),
            pgid: Number(found[3]),
            started_at: Date.parse(found[5])
          }
        ];
  });
}

/**
 * @param {string} workspace
 * @param {any} attempt
 */
function ownerOf(workspace, attempt) {
  if (attempt.transport !== 'hub') {
    return attempt.process_identity;
  }
  const dir = hubAttemptDirectory(workspace, attempt.attempt_id);
  const owner = readHubRecord(dir, 'owner.json', attempt.attempt_id);
  if (
    !owner ||
    owner.bead_id !== attempt.bead_id ||
    !owner.pane_id ||
    owner.pane_id !== attempt.interactive?.pane_id ||
    owner.mux !== 'herdr'
  ) {
    return null;
  }
  return {
    pid: owner.bootstrap_pid,
    pgid: owner.pane_group,
    started_at: owner.bootstrap_started_at
  };
}

/**
 * @param {VerificationQueue} host
 * @param {string} attempt_id
 */
function boundOffer(host, attempt_id) {
  const offer = privateRecord(offerPath(host, attempt_id));
  if (!offer || offer.attempt_id !== attempt_id) {
    return null;
  }
  const record = privateRecord(offer.file);
  const request = record?.request;
  const journal = journalOf(offer);
  if (
    !request ||
    offer.file !==
      path.join(
        host.directory,
        digest(request.request_id) +
          (offer.generation === 1 ? '' : '-' + offer.generation) +
          (request.turn ? '-fence-' + request.turn.fence : '') +
          '.json'
      ) ||
    offer.binding !== digest(record) ||
    request.attempt_id !== attempt_id ||
    request.owner !== attempt_id ||
    request.bead_id !== offer.bead_id ||
    request.candidate !== offer.candidate ||
    request.worktree !== offer.worktree ||
    request.scope !== 'full' ||
    request.kind !== 'test' ||
    request.stage !== 'pre-handoff' ||
    (request.worker_round && request.worker_round !== offer.generation) ||
    record.pid !== offer.wrapper.pid ||
    (journal !== offer.file && !journal.startsWith(offer.file + '.'))
  ) {
    return null;
  }
  return { ...offer, journal, request, record };
}

/**
 * A queue confirmation alone cannot release a push-only return. Recheck
 * the original repository capture and command binding at the receiver.
 *
 * @param {any} offer
 * @param {any} status
 */
function confirmedExit(offer, status) {
  const { record } = offer;
  const admitted = privateRecord(record.output + '.accepted');
  const exit = privateRecord(record.output + '.exit');
  return (
    status.state === 'finished' &&
    status.exit === 0 &&
    status.child_live === false &&
    Number.isSafeInteger(status.confirmed_ms) &&
    status.confirmed_ms >= status.finished_ms &&
    admitted?.ticket === status.ticket &&
    admitted.generation === status.generation &&
    admitted.attempts + 1 === status.attempts &&
    admitted.accepted_ms === status.accepted_ms &&
    exit?.exit === 0 &&
    exit.binding === offer.binding &&
    exit.hash ===
      createHash('sha256')
        .update(privateBytes(record.output + '.capture'))
        .digest('hex')
  );
}

/**
 * @param {any} offer
 * @param {any} owner
 * @param {ProcessRow[]} table
 * @param {number[][]} services
 */
function originalSession(offer, owner, table, services) {
  if (!exclusiveVerification(owner, offer.wrapper, table, services)) {
    return false;
  }
  let pid = offer.wrapper.pid;
  while (pid !== owner.pid) {
    const parent = table.find((row) => row.pid === pid);
    if (!parent) {
      return false;
    }
    pid = parent.ppid;
    if (pid === offer.request.owner_pid) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} attempt_id
 * @param {string} head
 * @param {string} branch
 */
export async function observeQuickFixTurn(attempt_id, head, branch) {
  const host = createVerificationQueue();
  const offer = boundOffer(host, attempt_id);
  const turn = offer?.request.turn;
  if (!turn || turn.owner !== attempt_id || offer.request.branch !== branch) {
    return;
  }
  if (!confirmedExit(offer, await host.call('status', offer.request))) {
    return;
  }
  const status = await host.call('status', turn);
  if (
    status.state === 'writing' &&
    status.write_sha === head &&
    status.fence === turn.fence
  ) {
    await host.call('observe', { ...turn, observation: 'included' });
  }
}

/**
 * @param {string} workspace
 * @param {Record<string,any>} attempts
 * @param {(repo:string,id:string)=>Promise<{ok:boolean,path?:string}>} owned
 * @param {(id:string)=>boolean} active
 * @param {(message:string)=>void} warn
 */
export async function inspectHandoffs(
  workspace,
  attempts,
  owned,
  active,
  warn
) {
  const host = createVerificationQueue();
  /** @type {(Handoff & {file:string,journal:string})[]} */
  const rows = [];
  if (!fs.existsSync(host.directory)) {
    return rows;
  }
  for (const [id, attempt] of Object.entries(attempts)) {
    if (
      (attempt.exec === 'session' && !attempt.continuity) ||
      attempt.attempt_id !== id ||
      (attempt.kind && attempt.kind !== 'implementation') ||
      !attempt.repo
    ) {
      continue;
    }
    try {
      if (!fs.existsSync(offerPath(host, id))) {
        continue;
      }
      const offer = boundOffer(host, id);
      if (
        !offer ||
        (!!offer.request.worker_round &&
          (!attempt.worker_decision ||
            attempt.worker_decision.version !== 1)) ||
        offer.bead_id !== attempt.bead_id ||
        offer.repo !== attempt.repo
      ) {
        continue;
      }
      const { file, journal, request, wrapper, bead_id } = offer;
      const decision = privateRecord(journal + '.decision');
      const resumed = privateRecord(journal + '.resume');
      if (
        decision?.accepted === false ||
        (resumed && resumed.phase !== 'push')
      ) {
        continue;
      }
      let status = await host.call('status', request);
      if (
        status.ticket !== offer.ticket ||
        status.generation !== offer.generation
      ) {
        continue;
      }
      const turn =
        request.turn?.owner === id &&
        attempt.quickfix_lane === true &&
        request.turn.candidate === request.candidate &&
        request.turn.base_sha === request.base_sha &&
        request.branch === attempt.target_base
          ? request.turn
          : null;
      const abandon = async () => {
        if (
          !decision?.accepted ||
          decision.ticket !== status.ticket ||
          decision.binding !== offer.binding
        ) {
          return;
        }
        await host.call('cancel', request);
        if (turn) {
          await host.call('yield', turn).catch(() => {});
        }
        savePrivate(journal + '.resume', { phase: 'aborted' }, true);
        publishCheck(workspace, bead_id, null);
      };
      if (attempt.status !== 'running' || !active(id)) {
        await abandon();
        continue;
      }
      const live_control = attempt.continuity
        ? readHubRecord(hubAttemptDirectory(workspace, id), 'control.json', id)
        : null;
      if (
        attempt.continuity &&
        (attempt.continuity.phase !== 'work' ||
          live_control?.phase !== 'work' ||
          !live_control.authorized ||
          live_control.paused)
      ) {
        // The shared execution has its own consumers. Only disconnect this
        // wrapper after its receipt arrives, without cancelling their check.
        if (
          privateRecord(journal + '.done') &&
          !resumed &&
          decision?.accepted
        ) {
          if (turn) {
            await host.call('yield', turn).catch(() => {});
          }
          savePrivate(journal + '.resume', { phase: 'aborted' }, true);
        }
        continue;
      }
      const owner = ownerOf(workspace, attempt);
      const location = await owned(attempt.repo, bead_id);
      const table = await processes();
      const live =
        owner &&
        table.some(
          (row) =>
            row.pid === owner.pid &&
            row.pgid === owner.pgid &&
            row.started_at === owner.started_at
        );
      const authorized =
        live &&
        location.ok &&
        location.path &&
        fs.realpathSync(location.path) === fs.realpathSync(offer.worktree) &&
        active(id);
      if (
        !authorized ||
        (decision &&
          (digest(decision.owner) !== digest(owner) ||
            decision.ticket !== offer.ticket ||
            decision.binding !== offer.binding))
      ) {
        await abandon();
        continue;
      }
      const expected =
        turn?.head ||
        (request.candidate.length === 40 ? request.candidate : null);
      if (expected) {
        const head = await execute('git', ['rev-parse', 'HEAD'], {
          cwd: offer.worktree,
          timeout: 5000
        });
        if (head.stdout.trim() !== expected) {
          await abandon();
          continue;
        }
      }
      const listServices = () =>
        live_control?.owner ? sessionServices(live_control.owner, table) : [];
      if (resumed) {
        if (
          !turn ||
          resumed.ticket !== status.ticket ||
          resumed.binding !== offer.binding ||
          !decision?.accepted ||
          !confirmedExit(offer, status)
        ) {
          continue;
        }
        const landing = await host.call('status', turn);
        if (
          !['held', 'writing'].includes(landing.state) ||
          landing.fence !== turn.fence
        ) {
          continue;
        }
        if (
          landing.state === 'held' &&
          startedNewTask(owner, wrapper, table, listServices())
        ) {
          // Until the provider records the write, a new live task needs its
          // ordinary physical slot. The turn never grants permission to edit.
          continue;
        }
        rows.push({
          attempt_id: id,
          bead_id,
          file,
          journal,
          phase: 'push',
          at_ms: resumed.at_ms
        });
        publishCheck(
          workspace,
          bead_id,
          {
            phase: 'push',
            kind: 'test',
            since_ms: resumed.at_ms,
            at_ms: Date.now()
          },
          { attempt_id: id }
        );
        continue;
      }
      const done = privateRecord(journal + '.done');
      if (done) {
        // The check may have ended after the first reading.
        status = await host.call('status', request);
      }
      if (
        done &&
        attempt.continuity &&
        !(await workerVerificationOwner(
          request,
          path.join(hubAttemptDirectory(workspace, id), 'control.json')
        ).catch(() => false))
      ) {
        if (turn) {
          await host.call('yield', turn).catch(() => {});
        }
        continue;
      }
      if (!originalSession(offer, owner, table, listServices())) {
        const wrapper_live = table.some(
          (row) =>
            row.pid === wrapper.pid &&
            row.pgid === wrapper.pgid &&
            row.started_at === wrapper.started_at
        );
        if (!wrapper_live) {
          await abandon();
        } else if (decision?.accepted && turn && done) {
          await host.call('yield', turn).catch(() => {});
        }
        continue;
      }
      if (!decision) {
        if (
          done ||
          !['waiting', 'ready', 'running'].includes(status.state) ||
          !active(id) ||
          !savePrivate(
            journal + '.decision',
            {
              accepted: true,
              owner,
              ticket: status.ticket,
              binding: offer.binding
            },
            true
          )
        ) {
          continue;
        }
      }
      const link = privateRecord(file.slice(0, -5) + '.link');
      const source =
        link &&
        link.consumer === offer.binding &&
        link.inputs === offer.record.environment &&
        link.ticket === status.ticket
          ? privateRecord(link.source)
          : null;
      const execution =
        source && digest(source.request) === link.execution
          ? source.request
          : request;
      const executing =
        execution === request ? status : await host.call('status', execution);
      const reused =
        source &&
        source.pid !== wrapper.pid &&
        executing.state === 'finished' &&
        executing.exit === 0 &&
        digest(privateRecord(file.slice(0, -5) + '.link.confirmed')) ===
          digest(link);
      const phase = done
        ? 'return'
        : executing.state === 'running'
          ? 'running'
          : ['waiting', 'ready'].includes(executing.state)
            ? 'waiting'
            : 'checking';
      const at_ms = done?.at_ms ?? executing.started_ms ?? status.accepted_ms;
      if (done && turn) {
        const landing = await host.call('status', turn);
        if (
          done.ticket === status.ticket &&
          done.exit === 0 &&
          confirmedExit(offer, status) &&
          landing.state === 'held' &&
          landing.fence === turn.fence &&
          active(id)
        ) {
          savePrivate(
            journal + '.resume',
            {
              phase: 'push',
              at_ms: Date.now(),
              ticket: status.ticket,
              binding: offer.binding
            },
            true
          );
          rows.push({
            attempt_id: id,
            bead_id,
            file,
            journal,
            phase: 'push',
            at_ms
          });
          continue;
        }
        if (landing.state === 'held') {
          await host.call('yield', turn);
        }
      }
      rows.push({ attempt_id: id, bead_id, file, journal, phase, at_ms });
      publishCheck(
        workspace,
        bead_id,
        {
          kind: 'test',
          phase,
          since_ms: at_ms,
          at_ms: Date.now(),
          granted: executing.granted,
          ahead: executing.ahead,
          reused: reused
            ? true
            : executing.attempts > 0 && !source
              ? false
              : undefined
        },
        {
          attempt_id: id,
          run_id: digest(execution.request_id) + '/test',
          source_attempt: execution.attempt_id,
          source_bead: execution.bead_id
        }
      );
    } catch {
      warn('verification handoff unavailable');
    }
  }
  return rows;
}

/**
 * @param {string} file
 * @param {string} journal
 */
export function resumeVerification(file, journal) {
  const decision = privateRecord(journal + '.decision');
  const done = privateRecord(journal + '.done');
  if (
    !decision?.accepted ||
    done?.ticket !== decision.ticket ||
    digest(privateRecord(file)) !== decision.binding
  ) {
    return;
  }
  savePrivate(
    journal + '.resume',
    {
      phase: 'implementation',
      at_ms: Date.now(),
      ticket: decision.ticket,
      binding: decision.binding
    },
    true
  );
}
