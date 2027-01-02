/**
 * The bootstrap's closure releases the slot. Only the local hub can attest
 * to the separate lifetime of the conversation restored after a reboot.
 *
 * @import { Attempt, Queue } from './queue-store.js'
 * @import { PaneRow } from './tmux-launcher.js'
 * @typedef {ReturnType<typeof import('./queue-store.js').createQueueStore>} Store
 * @typedef {'completed'|'retry'|'failure_resume'|'prerequisite'} Basis
 * @typedef {{basis:Basis,revision:string}} Authority
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { restoredWindowReason } from '../../app/utils/failure-sentences.js';
import {
  hubAttemptDirectory,
  hubRecordAbsent,
  matchesHubBootstrap,
  readHubRecord,
  writeHubRecord
} from './hub-attempt.js';
import { workspaceStateDir } from './state-paths.js';
import { privateRecord, savePrivate } from './verification-queue.js';
import { supportsRestoredWindow } from './worker-delivery.js';

const REQUEST = 'restored-close.json';
const NOTICES = 'restored-notices.json';
const TOKEN = /^[a-zA-Z0-9_.:-]{1,256}$/u;
const TARGET = /^[0-9a-f]{64}$/u;

/** @param {string} workspace */
function pendingDirectory(workspace) {
  return path.join(workspaceStateDir(workspace), 'restored-pending');
}

/**
 * A marker is only a lookup key. Never interpolate it in a path, or let
 * an archived record override a live one with the same attempt ID.
 *
 * @param {Store} store
 * @param {string} workspace
 * @param {PaneRow[]|null} rows
 */
export function restoredCandidates(store, workspace, rows) {
  const attempts = store.snapshot(workspace).attempts;
  const found = new Map(
    Object.values(attempts)
      .filter((a) => a.restored_window)
      .map((a) => [a.attempt_id, a])
  );
  /** @param {unknown} id */
  function discover(id) {
    if (typeof id !== 'string' || !TOKEN.test(id) || found.has(id)) {
      return;
    }
    const dir = hubAttemptDirectory(workspace, id);
    const gone = readHubRecord(dir, 'gone.json', id);
    if (gone?.restored !== true || typeof gone.bead_id !== 'string') {
      return;
    }
    const attempt = store.readAttempt(workspace, gone.bead_id, id);
    if (
      attempt?.attempt_id === id &&
      attempt.bead_id === gone.bead_id &&
      attempt.hub_phase === 'closed' &&
      attempt.transport === 'hub' &&
      (!Object.hasOwn(attempts, id) || attempts[id].bead_id === gone.bead_id)
    ) {
      found.set(id, attempt);
    }
  }
  for (const row of rows ?? []) {
    if (row.dead === '0' && row.attempt_id) {
      discover(row.attempt_id);
    }
  }
  // This index only contains outstanding closes, including ones whose
  // attempt has already left the queue and whose pane is no longer listed.
  const dir = pendingDirectory(workspace);
  if (fs.existsSync(dir)) {
    /** @type {string[]} */
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      return found.values();
    }
    for (const file of files) {
      if (!TARGET.test(file)) {
        continue;
      }
      try {
        discover(privateRecord(path.join(dir, file))?.attempt_id);
      } catch {
        // A torn index entry does not disqualify the neighboring windows.
      }
    }
  }
  return found.values();
}

/**
 * A final pre-launch inspection also runs after the display flag cleared.
 *
 * @param {string} workspace
 * @param {Attempt|undefined|null} attempt
 */
export function hasRestoredWindow(workspace, attempt) {
  return (
    !!attempt &&
    (Boolean(attempt.restored_window) ||
      (attempt.transport === 'hub' &&
        attempt.hub_phase === 'closed' &&
        readHubRecord(
          hubAttemptDirectory(workspace, attempt.attempt_id),
          'gone.json',
          attempt.attempt_id
        )?.restored === true))
  );
}

/**
 * Read-only inspection for a delivery. A pending close has to reach a
 * terminal result before an absent listing can authorize cleanup.
 *
 * @param {string} workspace
 * @param {Attempt} attempt
 * @param {import('./worker-session.js').WorkerHub|undefined} hub
 */
export async function deliveryWindowState(workspace, attempt, hub) {
  const { attempt_id, session_id, bead_id } = attempt;
  if (!hub || !session_id || !TOKEN.test(attempt_id)) {
    return 'unknown';
  }
  const dir = hubAttemptDirectory(workspace, attempt_id);
  const control = privateRecord(path.join(dir, 'control.json'));
  const owner = readHubRecord(dir, 'owner.json', attempt_id);
  const conversation = privateRecord(path.join(dir, 'conversation.json'));
  if (
    !owner ||
    owner.bead_id !== bead_id ||
    owner.mux !== 'herdr' ||
    !matchesHubBootstrap(conversation, owner) ||
    conversation?.session_id !== session_id ||
    control?.root_dir !== workspace ||
    control.attempt_id !== attempt_id ||
    control.bead_id !== bead_id ||
    control.agent !== attempt.runner ||
    control.session_id !== session_id ||
    !control.window_id
  ) {
    return 'unknown';
  }
  const body = { version: 1, root_dir: workspace, attempt_id };
  const prior =
    privateRecord(path.join(dir, REQUEST)) ??
    privateRecord(path.join(pendingDirectory(workspace), path.basename(dir)));
  if (prior) {
    if (
      prior.session_id !== session_id ||
      prior.attempt_id !== attempt_id ||
      prior.window_id !== control.window_id ||
      !TOKEN.test(prior.request_id)
    ) {
      return 'unknown';
    }
    const status = await hub('worker-restored status', {
      ...body,
      request_id: prior.request_id
    });
    if (
      !status?.ok ||
      status.version !== 1 ||
      status.request_id !== prior.request_id ||
      status.attempt_id !== attempt_id ||
      status.target !== prior.target ||
      !['refused', 'completed'].includes(status.outcome)
    ) {
      return 'unknown';
    }
  }
  const inspected = await hub('worker-restored inspect', body);
  if (
    !inspected?.ok ||
    inspected.version !== 1 ||
    inspected.mux !== 'herdr' ||
    inspected.attempt_id !== attempt_id
  ) {
    return 'unknown';
  }
  if (inspected.state === 'absent') {
    return 'absent';
  }
  return inspected.state === 'present' &&
    inspected.window_id === control.window_id &&
    TARGET.test(inspected.target) &&
    !inspected.reason
    ? 'present'
    : 'unknown';
}

/**
 * @param {{store:Store,hub?:import('./worker-session.js').WorkerHub,now:()=>number,
 *   list:()=>Promise<PaneRow[]|null>,grace:number,boot:number|null,tolerance:number,
 *   legacyGone:(pane:string,owner:any)=>Promise<boolean>,
 *   changed:()=>void,notify:(pane:string,reason?:string)=>void,
 *   authority:(q:Queue)=>Authority|null,verify:()=>Promise<boolean>,
 *   workspace:string,attempt:Attempt,rows?:PaneRow[]|null,basis?:Basis}} input
 */
export async function checkRestoredWindow(input) {
  const { store, workspace, attempt, hub, now, authority } = input;
  const { attempt_id, bead_id, session_id, runner } = attempt;
  const dir = hubAttemptDirectory(workspace, attempt_id);
  const index = path.join(pendingDirectory(workspace), path.basename(dir));
  const rows = input.rows === undefined ? await input.list() : input.rows;
  const live = rows?.filter(
    (row) =>
      row.dead === '0' &&
      (row.attempt_id === attempt_id ||
        (session_id && row.session_id === session_id))
  );
  const marker = live?.find((row) => row.attempt_id === attempt_id);
  const pane = marker?.pane ?? attempt.interactive?.pane_id ?? '';
  const snapshot = () => store.snapshot(workspace);
  const owner = readHubRecord(dir, 'owner.json', attempt_id);
  const gone = readHubRecord(dir, 'gone.json', attempt_id);
  const request_file = path.join(dir, REQUEST);
  const notice_file = path.join(dir, NOTICES);

  /**
   * @param {Attempt['restored_window']} state
   * @param {string} [reason]
   */
  function project(state, reason) {
    const current = snapshot().attempts[attempt_id];
    if (
      current &&
      current.hub_phase === 'closed' &&
      current.session_id === session_id &&
      (state !== current.restored_window ||
        reason !== current.restored_window_reason)
    ) {
      if (
        !store.updateAttempt(workspace, {
          attempt_id,
          patch: { restored_window: state, restored_window_reason: reason }
        }).ok
      ) {
        return true;
      }
      input.changed();
    }
    return state !== undefined;
  }

  // Preserve pre-extension recovery outside the reboot path. A same-boot
  // loss never authorizes a restored close, even if the pane was moved.
  if (
    input.boot !== null &&
    owner?.bootstrap_started_at > 0 &&
    owner.bootstrap_started_at > input.boot + input.tolerance &&
    hubRecordAbsent(dir, REQUEST)
  ) {
    if (!live) {
      return project(
        attempt.restored_window === 'blocked' ? 'blocked' : 'unconfirmed',
        attempt.restored_window_reason
      );
    }
    if (!live.length) {
      return project(undefined);
    }
    if (
      attempt.restored_window !== 'blocked' &&
      attempt.status !== 'done' &&
      attempt.restored_window
    ) {
      project('blocked');
      input.notify(pane);
    }
    return true;
  }

  /** @param {any} [record] */
  function clearGrace(record = privateRecord(notice_file)) {
    if (record?.since !== undefined) {
      delete record.since;
      delete record.transient;
      writeHubRecord(dir, NOTICES, record);
    }
  }

  /**
   * Persist before announcing. A status query or a restart can revisit this
   * attempt after it has been transferred out of the live queue.
   *
   * @param {unknown} raw
   */
  function hold(raw) {
    const reason = restoredWindowReason(raw);
    const record = privateRecord(notice_file) ?? { attempt_id, notified: [] };
    const transient = [
      'unreadable',
      'awaiting_exit',
      'process_remains',
      'reconcile_request'
    ].includes(reason);
    if (transient) {
      if (record.since === undefined || record.transient !== reason) {
        record.transient = reason;
        record.since = now();
        writeHubRecord(dir, NOTICES, record);
      }
      if (now() - record.since < input.grace) {
        return project('unconfirmed');
      }
    } else {
      clearGrace(record);
    }
    if (!record.notified.includes(reason)) {
      record.notified.push(reason);
      writeHubRecord(dir, NOTICES, record);
      input.notify(pane, reason);
    }
    return project('blocked', reason);
  }

  /** @param {any} response */
  function valid(response) {
    return (
      response?.ok === true &&
      response.mux === 'herdr' &&
      response.version === 1 &&
      response.attempt_id === attempt_id
    );
  }
  const body = { version: 1, root_dir: workspace, attempt_id };
  /** @param {any} request */
  function cancel(request) {
    if (
      request.state === 'pending' &&
      privateRecord(request_file)?.request_id === request.request_id
    ) {
      writeHubRecord(dir, REQUEST, { ...request, state: 'cancelled' });
    }
  }
  /** @param {any} request */
  function current(request) {
    const decision = authority(snapshot());
    return (
      decision?.basis === request.basis &&
      decision?.revision === request.revision
    );
  }
  /** @param {any} request
   * @param {any} reply
   */
  function matches(request, reply) {
    return (
      valid(reply) &&
      reply.request_id === request.request_id &&
      reply.target === request.target &&
      reply.window_id === request.window_id &&
      typeof reply.attempted === 'boolean'
    );
  }
  async function absent() {
    const fresh = await input.list();
    if (
      !fresh ||
      fresh.some(
        (row) =>
          row.dead === '0' &&
          (row.attempt_id === attempt_id || row.session_id === session_id)
      )
    ) {
      return hold('awaiting_exit');
    }
    clearGrace();
    if (
      (input.basis === 'retry' || input.basis === 'failure_resume') &&
      !snapshot().auto_advance
    ) {
      return project('unconfirmed');
    }
    if (!project(undefined)) {
      fs.rmSync(index, { force: true });
      return false;
    }
    return true;
  }
  /** @param {any} result */
  async function refused(result) {
    if (result.state === 'absent') {
      // A person can close the pane after inspection. Confirm the current
      // conversation and process before releasing that person's window wait.
      const inspected = await hub?.('worker-restored inspect', body);
      if (!valid(inspected) || inspected.state !== 'absent') {
        return hold(inspected?.reason || 'awaiting_exit');
      }
      return absent();
    }
    const reason = result.state_reason || result.reason;
    return hold(restoredWindowReason(reason) === reason ? reason : 'refused');
  }
  try {
    const info = fs.lstatSync(dir);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o7777) !== 0o700 ||
      fs.lstatSync(path.dirname(dir)).isSymbolicLink()
    ) {
      return project('unconfirmed');
    }
    let prior = privateRecord(request_file);
    const indexed = privateRecord(index);
    if (indexed && !prior) {
      // A crash between indexing and publication still owns this number.
      // Status fences a late delivery before any replacement is considered.
      if (
        indexed.attempt_id !== attempt_id ||
        indexed.root_dir !== workspace ||
        indexed.session_id !== session_id
      ) {
        return hold('awaiting_exit');
      }
      prior = { ...indexed, state: 'cancelled' };
      if (!savePrivate(request_file, prior, true)) {
        return hold('awaiting_exit');
      }
    }
    const control = privateRecord(path.join(dir, 'control.json'));
    const conversation = privateRecord(path.join(dir, 'conversation.json'));
    if (
      !session_id ||
      !runner ||
      !TOKEN.test(attempt_id) ||
      owner?.bead_id !== bead_id ||
      owner.mux !== 'herdr' ||
      gone?.restored !== true ||
      !matchesHubBootstrap(gone, owner) ||
      !matchesHubBootstrap(conversation, owner) ||
      conversation?.session_id !== session_id ||
      !hubRecordAbsent(dir, 'exit.json') ||
      control?.root_dir !== workspace ||
      control.attempt_id !== attempt_id ||
      control.bead_id !== bead_id ||
      control.session_id !== session_id ||
      control.agent !== runner ||
      control.pane !== owner.pane_id ||
      !control.window_id
    ) {
      return hold('unreadable');
    }
    if (prior && input.basis && !current(prior)) {
      cancel(prior);
    }
    if (!hub || !(await supportsRestoredWindow(hub, runner))) {
      if (
        !prior &&
        live?.length === 0 &&
        (await input.legacyGone(pane, owner))
      ) {
        return absent();
      }
      return hold(prior ? 'awaiting_exit' : 'unsupported');
    }
    if (prior) {
      if (
        prior.attempt_id !== attempt_id ||
        prior.session_id !== session_id ||
        prior.bead_id !== bead_id ||
        prior.root_dir !== workspace ||
        prior.window_id !== control.window_id ||
        typeof prior.request_id !== 'string' ||
        !TOKEN.test(prior.request_id) ||
        !TARGET.test(prior.target)
      ) {
        return hold('unreadable');
      }
      const status = await hub('worker-restored status', {
        ...body,
        request_id: prior.request_id
      });
      if (
        !matches(prior, status) ||
        !['completed', 'refused'].includes(status.outcome)
      ) {
        return hold(
          status?.state === 'blocked' ? status.state_reason : 'awaiting_exit'
        );
      }
      if (status.outcome === 'completed') {
        return status.state === 'absent' && status.attempted
          ? absent()
          : hold(status.state_reason || 'awaiting_exit');
      }
      if (
        status.state === 'absent' ||
        status.attempted ||
        ['already_attempted', 'reconcile_request'].includes(status.reason)
      ) {
        return refused(status);
      }
    }
    if (!rows) {
      return hold('unreadable');
    }
    if (
      input.boot === null ||
      !Number.isFinite(owner.bootstrap_started_at) ||
      owner.bootstrap_started_at <= 0 ||
      owner.bootstrap_started_at + input.tolerance >= input.boot ||
      !Number.isSafeInteger(gone.at) ||
      gone.at <= input.boot ||
      gone.at > now()
    ) {
      return hold('reboot_unconfirmed');
    }
    const decision = authority(snapshot());
    const observed = await hub('worker-restored inspect', body);
    if (!valid(observed) || observed.state === 'unknown') {
      return hold('unreadable');
    }
    if (observed.state === 'absent') {
      return absent();
    }
    if (observed.state === 'blocked') {
      return hold(observed.reason);
    }
    if (
      observed.state !== 'present' ||
      observed.window_id !== control.window_id ||
      typeof observed.target !== 'string' ||
      !TARGET.test(observed.target)
    ) {
      return hold('unreadable');
    }
    if (
      !marker ||
      live?.length !== 1 ||
      (marker.session_id && marker.session_id !== session_id)
    ) {
      return hold(
        live && live.length > 1 ? 'multiple_windows' : 'session_changed'
      );
    }
    clearGrace();
    if (
      !input.basis ||
      !decision ||
      !current(decision) ||
      !(await input.verify()) ||
      !current(decision)
    ) {
      return project('unconfirmed');
    }
    const request = {
      ...body,
      ...decision,
      bead_id,
      session_id,
      window_id: control.window_id,
      target: observed.target,
      request_id: randomUUID(),
      state: 'pending'
    };
    if (
      privateRecord(request_file)?.request_id !== prior?.request_id ||
      !savePrivate(index, request, !prior)
    ) {
      return hold('awaiting_exit');
    }
    writeHubRecord(dir, REQUEST, request);
    const release = store.guardRestoredClose(workspace, (next) => {
      const changed = authority(next);
      if (
        changed?.revision !== request.revision ||
        changed.basis !== request.basis
      ) {
        try {
          cancel(request);
        } catch {
          // A lost ticket cannot be read by the hub. Do not prevent
          // independent queue changes from reaching disk.
        }
      }
    });
    try {
      const result = await hub('worker-restored close', {
        ...body,
        request_id: request.request_id
      });
      if (matches(request, result)) {
        if (
          result.outcome === 'completed' &&
          result.attempted &&
          result.state === 'absent'
        ) {
          return absent();
        }
        if (result.outcome === 'refused') {
          return refused(result);
        }
      }
      return hold('awaiting_exit');
    } catch (error) {
      // No retry follows a lost response. If a late invocation has not
      // executed yet, invalidate the ticket before dropping the guard.
      cancel(request);
      throw error;
    } finally {
      release();
    }
  } catch {
    return hold(hubRecordAbsent(dir, REQUEST) ? 'unreadable' : 'awaiting_exit');
  }
}
