import { randomBytes } from 'node:crypto';
import node_fs from 'node:fs';
import path from 'node:path';
import { debug } from '../logging.js';
import { noticeOwnerPath } from './state-paths.js';

const log = debug('worker:notice-owner');
const DEADLINE_MS = 10000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const KEY = /^notice:([A-Za-z0-9._-]{1,128}):[0-9a-f]{16}$/;

/**
 * @typedef {ReturnType<typeof import('./notify.js').createNotifier>} Notifier
 * @typedef {ReturnType<typeof import('./history-feed.js').createHistoryFeed>} Feed
 * @typedef {{method:'needs_human'|'hold',input:Parameters<Notifier['needsHuman']>[0]}|{method:'awaiting_user',input:Parameters<Notifier['awaitingUser']>[0]}} Call
 * @typedef {'bridge'|'worker'} Owner
 * @typedef {Call & {key:string,bead_id:string,first_requested_at:number,deadline_at:number,window:boolean,owner:Owner|null,owner_at:number|null,state:'pending'|'bridge'|'sending'|'sent'|'unknown'}} Notice
 * @typedef {{enabled:boolean,at:number,seq:number}} Cutover
 * @typedef {{cutover:Cutover|null,records:Record<string, Notice>}} Ledger
 */

/** @param {unknown} key
 * @returns {key is string}
 */
export function isNoticeKey(key) {
  return typeof key === 'string' && KEY.test(key);
}

/** @param {Call} call */
function hasWindow(call) {
  if (call.method === 'awaiting_user') {
    return (
      call.input.session === 'launched' ||
      call.input.session === 'already_running'
    );
  }
  return (
    call.method === 'needs_human' &&
    (call.input.conversation?.session === 'launched' ||
      call.input.conversation?.session === 'already_running')
  );
}

/**
 * @param {string} key
 * @param {any} row
 * @returns {row is Notice}
 */
function validNotice(key, row) {
  if (
    !isNoticeKey(key) ||
    row?.key !== key ||
    row.bead_id !== KEY.exec(key)?.[1] ||
    row.input?.bead_id !== row.bead_id ||
    !['needs_human', 'hold', 'awaiting_user'].includes(row.method) ||
    row.window !== hasWindow(row) ||
    !Number.isSafeInteger(row.first_requested_at) ||
    row.first_requested_at < 0 ||
    row.deadline_at !== row.first_requested_at + DEADLINE_MS
  ) {
    return false;
  }
  if (row.owner === null) {
    return !row.window && row.owner_at === null && row.state === 'pending';
  }
  if (!Number.isSafeInteger(row.owner_at) || row.owner_at < 0) {
    return false;
  }
  return row.owner === 'bridge'
    ? row.state === 'bridge'
    : !row.window &&
        row.owner === 'worker' &&
        ['sending', 'sent', 'unknown'].includes(row.state);
}

/**
 * @param {typeof node_fs} fs
 * @param {string} file
 * @returns {Ledger}
 */
function load(fs, file) {
  /** @type {Ledger} */
  const ledger = { cutover: null, records: {} };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      data?.version !== 1 ||
      !data.records ||
      typeof data.records !== 'object' ||
      Array.isArray(data.records)
    ) {
      return ledger;
    }
    const cutover = data.cutover;
    if (
      typeof cutover?.enabled === 'boolean' &&
      Number.isSafeInteger(cutover.at) &&
      cutover.at >= 0 &&
      Number.isSafeInteger(cutover.seq) &&
      cutover.seq >= 0
    ) {
      ledger.cutover = {
        enabled: cutover.enabled,
        at: cutover.at,
        seq: cutover.seq
      };
    }
    for (const [key, row] of Object.entries(data.records)) {
      if (validNotice(key, row)) {
        ledger.records[key] = row;
      }
    }
  } catch {
    // An absent or unreadable cutover keeps the original notifier active.
  }
  return ledger;
}

/**
 * One synchronous writer per attached workspace. Only the notification itself
 * runs outside the durable ownership transition.
 *
 * @param {{workspace_root:string,notifier:Notifier,feed:Pick<Feed,'record'|'lastSeq'>,fs?:typeof node_fs,now?:()=>number,setTimer?:(fn:()=>void,ms:number)=>NodeJS.Timeout,clearTimer?:(timer:NodeJS.Timeout)=>void}} options
 */
export function createNoticeOwner(options) {
  const {
    workspace_root,
    notifier,
    feed,
    fs = node_fs,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout
  } = options;
  const file = noticeOwnerPath(workspace_root);
  let ledger = load(fs, file);
  /** @type {Map<string,NodeJS.Timeout>} */
  const timers = new Map();
  let stopped = false;

  /**
   * Publish in memory only after the replacement succeeds. A failed claim
   * cannot authorize a send or hide the pending request from another claimant.
   *
   * @param {Notice|null} notice
   * @param {Cutover|null} [cutover]
   */
  function save(notice, cutover = ledger.cutover) {
    const records = { ...ledger.records };
    if (notice) {
      records[notice.key] = notice;
    }
    const cutoff = now() - RETENTION_MS;
    for (const row of Object.values(records)) {
      if (row.owner_at !== null && row.owner_at < cutoff) {
        delete records[row.key];
      }
    }
    const next = { version: 1, cutover, records };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + '.' + randomBytes(8).toString('hex');
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), {
        flag: 'wx',
        mode: 0o600,
        flush: true
      });
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    ledger = next;
  }

  function getCutover() {
    return ledger.cutover ?? { enabled: false, at: null, seq: 0 };
  }

  /** @param {boolean} enabled */
  function setCutover(enabled) {
    if (enabled !== getCutover().enabled) {
      save(null, { enabled, at: now(), seq: feed.lastSeq() });
    }
    return getCutover();
  }

  /** @param {string} key */
  function get(key) {
    const row = ledger.records[key];
    if (!row) {
      return null;
    }
    const { owner, state, first_requested_at, deadline_at } = row;
    return { key, owner, state, first_requested_at, deadline_at };
  }

  /**
   * @param {Notice} row
   * @param {'notice_request'|'notice_owner'} kind
   */
  function record(row, kind) {
    feed.record({
      kind,
      source_event_id: kind + ':' + row.key,
      bead_id: row.bead_id,
      at:
        kind === 'notice_request'
          ? row.first_requested_at
          : (row.owner_at ?? row.first_requested_at),
      state: row.owner ?? 'pending',
      reason: row.method,
      refs: { notice_key: row.key }
    });
  }

  /** @param {Call} call */
  function direct(call) {
    if (call.method === 'awaiting_user') {
      return notifier.awaitingUser(call.input);
    }
    return call.method === 'hold'
      ? notifier.hold(call.input)
      : notifier.needsHuman(call.input);
  }

  /** @param {Notice} row */
  async function send(row) {
    try {
      await direct(row);
    } catch {
      // Even rejection cannot establish that the destination did not receive it.
      log('notice attempt rejected');
    }
    if (!stopped && ledger.records[row.key] === row) {
      try {
        save({ ...row, state: 'sent' });
      } catch {
        log('notice result unavailable');
      }
    }
  }

  /**
   * @param {string} key
   * @param {Owner} owner
   */
  function claimFor(key, owner) {
    const row = ledger.records[key];
    if (!row) {
      return null;
    }
    if (row.owner !== null) {
      return { key, owner: row.owner, claimed: false };
    }
    /** @type {Notice} */
    const claimed = {
      ...row,
      owner,
      owner_at: now(),
      state: owner === 'worker' ? 'sending' : 'bridge'
    };
    save(claimed);
    const timer = timers.get(key);
    if (timer) {
      clearTimer(timer);
      timers.delete(key);
    }
    record(claimed, 'notice_owner');
    if (owner === 'worker') {
      void send(claimed);
    }
    return { key, owner, claimed: true };
  }

  /** @param {Notice} row */
  function schedule(row) {
    const remaining = row.deadline_at - now();
    function expire() {
      timers.delete(row.key);
      try {
        claimFor(row.key, 'worker');
      } catch {
        log('notice claim failed');
      }
    }
    if (remaining <= 0) {
      expire();
      return;
    }
    const timer = setTimer(expire, remaining);
    timer.unref();
    timers.set(row.key, timer);
  }

  /** @param {Call} call */
  function request(call) {
    if (!ledger.cutover?.enabled) {
      return direct(call);
    }
    /** @type {Notice} */
    let row;
    try {
      const { bead_id } = call.input;
      const first_requested_at = now();
      const window = hasWindow(call);
      row = {
        ...JSON.parse(JSON.stringify(call)),
        key: 'notice:' + bead_id + ':' + randomBytes(8).toString('hex'),
        bead_id,
        first_requested_at,
        deadline_at: first_requested_at + DEADLINE_MS,
        window,
        owner: window ? 'bridge' : null,
        owner_at: window ? first_requested_at : null,
        state: window ? 'bridge' : 'pending'
      };
      save(row);
    } catch {
      // No claimant can see an unsaved key, so the approved direct path keeps
      // the live request from being lost.
      log('notice reservation failed');
      return direct(call);
    }
    try {
      record(row, 'notice_request');
      if (row.window) {
        record(row, 'notice_owner');
      }
    } catch {
      log('notice record failed');
    }
    if (!row.window) {
      schedule(row);
    }
    return Promise.resolve();
  }

  const wrapped = { ...notifier };
  if (typeof notifier.needsHuman === 'function') {
    wrapped.needsHuman = (input) => request({ method: 'needs_human', input });
  }
  if (typeof notifier.hold === 'function') {
    wrapped.hold = (input) => request({ method: 'hold', input });
  }
  if (typeof notifier.awaitingUser === 'function') {
    wrapped.awaitingUser = (input) =>
      request({ method: 'awaiting_user', input });
  }

  for (const row of Object.values(ledger.records)) {
    if (row.state === 'sending') {
      try {
        save({ ...row, state: 'unknown' });
      } catch {
        log('notice recovery failed');
      }
    } else if (row.owner === null) {
      schedule(row);
    }
  }

  return {
    notifier: wrapped,
    getCutover,
    setCutover,
    get,
    /** @param {string} key */
    claim(key) {
      return claimFor(key, 'bridge');
    },
    /** @param {string} key */
    handoffFailed(key) {
      return claimFor(key, 'worker');
    },
    stop() {
      stopped = true;
      for (const timer of timers.values()) {
        clearTimer(timer);
      }
      timers.clear();
    }
  };
}
