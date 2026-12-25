import { randomBytes } from 'node:crypto';
import node_fs from 'node:fs';
import path from 'node:path';
import { latestImplementationAttempts } from '../../app/utils/active-attempts.js';
import { debug } from '../logging.js';
import { discardOperationActive } from './discard-phase.js';
import {
  afterRetry,
  haltConversation,
  haltOf,
  noticeOutcome,
  noticeView
} from './halt-actions.js';
import { hubAttemptDirectory, readHubRecord } from './hub-attempt.js';
import { completionHoldReturnState } from './queue-store.js';
import { SESSION_LANE_KIND } from './session-lane.js';
import { noticeOwnerPath } from './state-paths.js';

const log = debug('worker:notice-owner');
const DEADLINE_MS = 10000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long the channel post of a failure waits for its thread question, and how
 * often the hub is asked meanwhile (UI-r7q6). A failure whose conversation
 * opened has a question only once that window asks one.
 */
const QUESTION_WAIT_MS = 30 * 1000;
const WINDOW_WAIT_MS = 10 * 60 * 1000;
const QUESTION_POLL_MS = 3 * 1000;
const WINDOW_POLL_MS = 15 * 1000;
/** A wait that ran out while the server was down still asks the hub once. */
const RESTORED_WAIT_MS = 5 * 1000;
const KEY = /^notice:([A-Za-z0-9._-]{1,128}):[0-9a-f]{16}$/;

/**
 * @typedef {ReturnType<typeof import('./notify.js').createNotifier>} Notifier
 * @typedef {ReturnType<typeof import('./history-feed.js').createHistoryFeed>} Feed
 * @typedef {{method:'needs_human'|'hold',input:Parameters<Notifier['needsHuman']>[0]}|{method:'awaiting_user',input:Parameters<Notifier['awaitingUser']>[0]}} Call
 * @typedef {'bridge'|'worker'} Owner
 * @typedef {{attempt_id:string|null,running:string[],stops:string[],done:boolean}} Progress -
 * `running` names the attempts and repository operations under way, `stops`
 * what stands still until someone acts.
 * @typedef {{tmux_window:string|null,fresh:boolean,hub?:import('./worker-delivery.js').HubWindow,launched_at?:number,opening_id?:string|null,since?:number}} AskingWindow -
 * The conversation window that asks for a failure. A `fresh` one was opened for
 * it, so every question it ever asked counts.
 * @typedef {{until:number,before:Progress,seen:string[]|null,window?:AskingWindow,owns_window?:boolean}} ChannelWait
 * @typedef {'waiting'|'publishing'|'published'|'cancelled'} Publication
 * @typedef {{reason:import('./halt-actions.js').HaltOutcome,at:number,recorded?:true}} Closed -
 * How the halt of a notice ended. `recorded` once the history has it.
 * @typedef {Call & {key:string,bead_id:string,first_requested_at:number,deadline_at:number,window:boolean,owner:Owner|null,owner_at:number|null,state:'pending'|'bridge'|'sending'|'sent'|'unknown',publication?:Publication,watch?:ChannelWait,watched_at?:number,channel?:ChannelWait,halt?:import('./halt-actions.js').Halt,after_retry?:'same'|'other',closed?:Closed}} Notice -
 * `watch` tracks the responsible window independently of the channel post.
 * `window` records whether the request itself leaves questions to that window.
 * `halt` marks what stopped (UI-n22x) and is absent on a notice from before it
 * was kept. `after_retry` compares it with a retried halt right before it.
 * @typedef {{enabled:boolean,at:number,seq:number}} Cutover
 * @typedef {{version:number,root_dir:string,workspace_id:string,epoch:string,state:string,history_seq:number,hub_seq:number,relay_connected:boolean,reconciled:boolean}} Boundary
 * @typedef {{cutover:Cutover|null,records:Record<string, Notice>,continuity?:Boundary}} Ledger
 */

/** @param {unknown} key
 * @returns {key is string}
 */
export function isNoticeKey(key) {
  return typeof key === 'string' && KEY.test(key);
}

/**
 * The conversation window that was opened for a failure before it was told.
 *
 * @param {Call} call
 * @returns {AskingWindow|null}
 */
function windowOf(call) {
  const opened =
    call.method === 'awaiting_user'
      ? call.input
      : call.method === 'needs_human'
        ? call.input.conversation
        : null;
  return opened?.session === 'launched' || opened?.session === 'already_running'
    ? {
        tmux_window: opened.tmux_window ?? null,
        fresh: opened.session === 'launched'
      }
    : null;
}

/**
 * Where an issue stands, for telling later whether its failure still does.
 *
 * @param {import('./queue-store.js').Queue} queue
 * @param {string} bead_id
 * @returns {Progress}
 */
export function issueProgress(queue, bead_id) {
  const intent = queue.completion_intents[bead_id];
  return {
    attempt_id:
      latestImplementationAttempts(queue.attempts).get(bead_id)?.attempt_id ??
      null,
    running: [
      ...Object.values(queue.attempts)
        .filter(
          (attempt) =>
            attempt.bead_id === bead_id && attempt.status === 'running'
        )
        .map((attempt) => attempt.attempt_id),
      // A run of the settings screen belongs to no issue.
      ...Object.entries(queue.repo_operations)
        .filter(
          ([, { state, subjects }]) =>
            (state === 'queued' || state === 'running') &&
            (subjects.some((subject) => subject.bead_id === bead_id) ||
              (bead_id === 'manual' && subjects.length === 0))
        )
        .map(([operation_id]) => operation_id)
    ],
    stops: [
      ...(intent?.phase === 'needs_human'
        ? [`needs_human:${intent.terminal_reason?.reason ?? ''}`]
        : intent?.phase === 'holding'
          ? [`holding:${intent.hold?.head_sha ?? ''}`]
          : []),
      ...Object.values(queue.discard_operations)
        .filter(
          (operation) =>
            operation.bead_id === bead_id &&
            operation.last_error !== null &&
            discardOperationActive(operation)
        )
        .map((operation) => `discard:${operation.operation_id}`)
    ],
    done: queue.done.some((entry) => entry.bead_id === bead_id)
  };
}

/**
 * The conversation window an issue opened since a moment, or `due` while a merge
 * hold has yet to open its own.
 *
 * @param {import('./queue-store.js').Queue} queue
 * @param {string} bead_id
 * @param {number} since
 * @returns {{ tmux_window: string|null }|'due'|null}
 */
export function returnWindowOf(queue, bead_id, since) {
  const opened = Object.values(queue.interactive_sessions).find(
    (record) =>
      record.bead_id === bead_id &&
      record.kind !== SESSION_LANE_KIND &&
      record.launched_at >= since
  );
  if (opened) {
    return { tmux_window: opened.tmux_window ?? null };
  }
  return completionHoldReturnState(queue, bead_id).state === 'due'
    ? 'due'
    : null;
}

/** @param {any} channel */
function validWait(channel) {
  return (
    Number.isSafeInteger(channel?.until) &&
    Array.isArray(channel.before?.running) &&
    Array.isArray(channel.before.stops) &&
    (channel.seen === null || Array.isArray(channel.seen)) &&
    (channel.window === undefined || typeof channel.window?.fresh === 'boolean')
  );
}

/** @param {any} closed */
function validClose(closed) {
  return (
    Number.isSafeInteger(closed?.at) &&
    ['retried', 'session', 'replaced', 'settled'].includes(closed.reason)
  );
}

/**
 * Whether the thread waits for a person to act on this notice. A window that
 * opened with the failure asks for itself, and a post the Worker took over went
 * to the channel alone.
 *
 * @param {Notice} row
 */
function asksForAction(row) {
  return (
    !row.window && row.owner === 'bridge' && row.publication !== 'publishing'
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
    typeof row.window !== 'boolean' ||
    (row.publication === undefined
      ? row.window !== (windowOf(row) !== null)
      : !['waiting', 'publishing', 'published', 'cancelled'].includes(
          row.publication
        )) ||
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
    if (data.continuity?.version === 1) {
      ledger.continuity = data.continuity;
    }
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
        // A damaged wait costs the channel post, not the thread's claim.
        if (!validWait(row.channel)) {
          delete row.channel;
        }
        if (!validWait(row.watch)) {
          delete row.watch;
        }
        // Without its mark a notice reads like one from before marks were kept.
        if (typeof row.halt?.kind !== 'string') {
          delete row.halt;
        }
        if (!validClose(row.closed)) {
          delete row.closed;
        }
        ledger.records[key] = row;
      }
    }
  } catch {
    // An absent or unreadable cutover keeps the original notifier active.
  }
  return ledger;
}

/**
 * Whether a repository asks its questions in issue threads. For the notifiers
 * no workspace attachment owns, which read the durable boundary instead.
 *
 * @param {string|null} [workspace_root]
 */
export function usesThreads(workspace_root) {
  return (
    !!workspace_root &&
    !!load(node_fs, noticeOwnerPath(workspace_root)).continuity
  );
}

/**
 * One synchronous writer per attached workspace. Only the notification itself
 * runs outside the durable ownership transition.
 *
 * In a repository with issue threads the thread owns the question, and the
 * channel gets one more post of the same failure. That post waits here until
 * the hub shows whether the thread asks, because only then is it known whether
 * it must ring; the wait is saved with the notice (UI-r7q6). `returnWindow`
 * finds the conversation window an issue opened since a moment, or `due` while
 * a merge hold has yet to open its own.
 *
 * A notice that waits for a person ends with its halt (UI-n22x). `queue` is what
 * the halts are read off and `facts` what the queue does not hold about them.
 * `humanWait` says that a person still owes the issue an answer, `ownerRefusal`
 * that a newer session took it over; only the actions depend on those two.
 *
 * @param {{workspace_root:string,notifier:Notifier,feed:Pick<Feed,'record'|'append'|'lastSeq'>,attempt?:(bead_id:string)=>any,progress?:(bead_id:string)=>Progress,returnWindow?:(bead_id:string,since:number)=>{tmux_window:string|null}|'due'|null,queue?:()=>import('./queue-store.js').Queue,facts?:(bead_id:string)=>import('./halt-actions.js').HaltFacts,humanWait?:(bead_id:string)=>boolean,ownerRefusal?:(bead_id:string)=>Promise<string|null>,questions?:Pick<import('./worker-delivery.js').ThreadQuestions,'notice'|'ofWindow'>,fs?:typeof node_fs,now?:()=>number,setTimer?:(fn:()=>void,ms:number)=>NodeJS.Timeout,clearTimer?:(timer:NodeJS.Timeout)=>void}} options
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
  /** @type {Map<string,{deadline:NodeJS.Timeout,poll:NodeJS.Timeout|null}>} */
  const waits = new Map();
  /** @type {Map<string,NodeJS.Timeout>} */
  const polls = new Map();
  let stopped = false;
  /** @type {(() => void)|null} */
  let leave = null;
  let look_due = false;

  /**
   * Publish in memory only after the replacement succeeds. A failed claim
   * cannot authorize a send or hide the pending request from another claimant.
   *
   * @param {Notice|null} notice
   * @param {Cutover|null} [cutover]
   */
  function save(
    notice,
    cutover = ledger.cutover,
    continuity = ledger.continuity
  ) {
    const records = { ...ledger.records };
    if (notice) {
      records[notice.key] = notice;
    }
    const cutoff = now() - RETENTION_MS;
    for (const row of Object.values(records)) {
      if (
        row.owner_at !== null &&
        row.owner_at < cutoff &&
        !row.watch &&
        row.publication !== 'publishing' &&
        // An open notice is still shown somewhere, however old it is.
        (!asksForAction(row) || row.closed?.recorded)
      ) {
        delete records[row.key];
      }
    }
    const next = { version: 1, cutover, records, continuity };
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
    return {
      ...(ledger.cutover ?? { enabled: false, at: null, seq: 0 }),
      ...(ledger.continuity ? { continuity: ledger.continuity } : {})
    };
  }

  /** @param {Boundary} boundary */
  function setBoundary(boundary) {
    if (boundary.root_dir !== workspace_root) {
      throw new Error('workspace_changed');
    }
    save(null, ledger.cutover, boundary);
  }

  function reconciled() {
    return Object.values(ledger.records).every(
      (row) => row.owner !== null && !['sending', 'unknown'].includes(row.state)
    );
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
   * @param {string} bead_id
   * @param {any} attempt
   */
  function activeBinding(bead_id, attempt) {
    if (!attempt?.continuity || !attempt.session_id || !attempt.attempt_id) {
      return null;
    }
    const binding = readHubRecord(
      hubAttemptDirectory(workspace_root, attempt.attempt_id),
      'control.json',
      attempt.attempt_id
    );
    return binding?.active &&
      binding.root_dir === workspace_root &&
      binding.bead_id === bead_id &&
      binding.session_id === attempt.session_id &&
      !binding.close_reason &&
      binding.window_id
      ? binding
      : null;
  }

  /**
   * @param {Notice} row
   * @param {'notice_request'|'notice_owner'} kind
   */
  function record(row, kind) {
    const attempt =
      ledger.continuity &&
      row.window &&
      row.method === 'awaiting_user' &&
      kind === 'notice_request'
        ? options.attempt?.(row.bead_id)
        : null;
    const binding = activeBinding(row.bead_id, attempt);
    const current =
      binding &&
      attempt.continuity.question &&
      (!row.halt || row.halt.attempt_id === attempt.attempt_id) &&
      binding.question_id &&
      binding.event_id &&
      Number.isSafeInteger(binding.generation);
    const reason =
      row.method === 'awaiting_user'
        ? row.input.awaiting_user
        : row.input.reason;
    /** @type {Parameters<Feed['append']>[0]} */
    const fact = {
      kind,
      source_event_id: kind + ':' + row.key,
      bead_id: row.bead_id,
      ...(current
        ? {
            attempt_id: attempt.attempt_id,
            window_id: binding.window_id,
            session_id: binding.session_id,
            generation: binding.generation,
            call_id: binding.question_id
          }
        : {}),
      at:
        kind === 'notice_request'
          ? row.first_requested_at
          : (row.owner_at ?? row.first_requested_at),
      state:
        kind === 'notice_request' && !row.window
          ? 'pending'
          : (row.owner ?? 'pending'),
      reason: row.method,
      refs: {
        notice_key: row.key,
        ...(current ? { action_id: binding.event_id } : {}),
        ...(reason &&
        [
          'verify_lease_expired',
          'verification_failed',
          'deployment_failed',
          'review_conflict',
          'owner_mismatch',
          'usage_limit',
          'scope_change'
        ].includes(reason)
          ? { public_reason: reason }
          : {})
      }
    };
    if (row.publication) {
      return feed.append(fact);
    }
    feed.record(fact);
    return null;
  }

  /**
   * @param {Call} call
   * @param {[import('./notify.js').FailurePushOptions?]} options - The channel
   * post's verdict; the original path passes the call's input alone.
   */
  function direct(call, ...options) {
    if (call.method === 'awaiting_user') {
      return notifier.awaitingUser(call.input, ...options);
    }
    return call.method === 'hold'
      ? notifier.hold(call.input, ...options)
      : notifier.needsHuman(call.input, ...options);
  }

  /**
   * @param {string} bead_id
   * @returns {Progress}
   */
  function progressOf(bead_id) {
    try {
      const progress = options.progress?.(bead_id);
      if (progress) {
        return progress;
      }
      const queue = readQueue();
      if (queue) {
        return issueProgress(queue, bead_id);
      }
    } catch {
      log('issue progress unreadable');
    }
    return { attempt_id: null, running: [], stops: [], done: false };
  }

  /**
   * Whether the issue ran again, was taken up again or finished after its
   * failure was announced.
   *
   * @param {string} bead_id
   * @param {Progress} before
   */
  function moved(bead_id, before) {
    const now_at = progressOf(bead_id);
    return (
      (now_at.done && !before.done) ||
      (now_at.attempt_id !== null && now_at.attempt_id !== before.attempt_id) ||
      now_at.running.some((id) => !before.running.includes(id)) ||
      before.stops.some((stop) => !now_at.stops.includes(stop))
    );
  }

  /** @param {string} key */
  function endWait(key) {
    const wait = waits.get(key);
    if (wait) {
      clearTimer(wait.deadline);
      if (wait.poll) {
        clearTimer(wait.poll);
      }
      waits.delete(key);
    }
  }

  /**
   * @param {string} key
   * @param {Partial<ChannelWait>} patch
   */
  function saveWait(key, patch) {
    const row = ledger.records[key];
    if (!stopped && row?.channel) {
      save({ ...row, channel: { ...row.channel, ...patch } });
    }
  }

  /**
   * @param {Call} call
   * @param {import('./halt-actions.js').Halt|undefined} halt
   * @param {ReturnType<typeof readQueue>} queue
   * @returns {AskingWindow|null}
   */
  function responsibleWindow(call, halt, queue) {
    const candidate = windowOf(call);
    const { bead_id } = call.input;
    const attempt =
      call.method !== 'awaiting_user'
        ? null
        : queue
          ? latestImplementationAttempts(queue.attempts).get(bead_id)
          : options.attempt?.(bead_id);
    const binding = activeBinding(bead_id, attempt);
    const hub = binding ? { id: binding.window_id, subject: null } : undefined;
    // A refused redispatch can leave the old pane alive without a question.
    if (
      call.method === 'awaiting_user' &&
      !candidate &&
      !binding?.question_id
    ) {
      return null;
    }
    const opening =
      queue && halt && (call.method !== 'awaiting_user' || candidate)
        ? haltConversation(queue, bead_id, halt, 0, {
            open: true,
            strict: true
          })
        : null;
    if (
      opening?.tmux_window &&
      (!candidate?.fresh || opening.tmux_window === candidate.tmux_window)
    ) {
      const { tmux_window, opening_id, launched_at } = opening;
      return { tmux_window, fresh: true, opening_id, launched_at };
    }
    if (candidate?.fresh) {
      const launch =
        queue &&
        Object.values(queue.interactive_sessions).find(
          (record) =>
            record.bead_id === bead_id &&
            (record.kind === 'resolve' || record.kind === 'inquiry') &&
            record.tmux_window === candidate.tmux_window &&
            record.settled_at === null
        );
      return {
        ...candidate,
        launched_at: launch?.launched_at,
        opening_id: launch?.opening_id
      };
    }
    if (call.method !== 'awaiting_user') {
      return null;
    }
    const lane = queue?.interactive_sessions[bead_id + ':' + SESSION_LANE_KIND];
    if (
      lane &&
      lane.settled_at === null &&
      lane.attempt_id &&
      lane.attempt_id === attempt?.attempt_id
    ) {
      return {
        tmux_window: lane.tmux_window,
        fresh: false,
        hub,
        since: attempt.finished_at,
        launched_at: lane.launched_at
      };
    }
    const name = attempt?.interactive?.tmux_window;
    if (
      name &&
      !attempt.interactive.gone_at &&
      candidate?.tmux_window === name
    ) {
      return {
        tmux_window: name,
        fresh: false,
        since: attempt.finished_at,
        hub
      };
    }
    if (hub) {
      return {
        tmux_window: null,
        fresh: false,
        since: attempt.finished_at,
        hub
      };
    }
    return null;
  }

  /** @param {string} key */
  function stopPoll(key) {
    const timer = polls.get(key);
    if (timer) {
      clearTimer(timer);
      polls.delete(key);
    }
  }

  /**
   * Keep an interrupted publication replayable until both history events
   * exist. The journal deduplicates by the original source_event_id.
   *
   * @param {Notice} row
   */
  function publish(row) {
    if (
      !record(row, 'notice_request')?.ok ||
      !record(row, 'notice_owner')?.ok
    ) {
      throw new Error('notice history unavailable');
    }
    const published = {
      ...row,
      publication: /** @type {const} */ ('published')
    };
    save(published);
    // Only a durable request can replace an earlier post, including on replay.
    const records = Object.values(ledger.records);
    const earlier = records
      .slice(0, records.indexOf(published))
      .filter(
        (other) =>
          other.bead_id === published.bead_id &&
          !other.closed?.recorded &&
          asksForAction(other)
      );
    if (earlier.length) {
      const queue = readQueue();
      for (const previous of earlier) {
        endBy(previous, outcomeOf(queue, previous, published));
      }
    }
    if (published.channel) {
      if (published.window) {
        quiet(row.key);
      } else {
        waitForQuestion(
          row.key,
          Math.max(published.channel.until - now(), RESTORED_WAIT_MS)
        );
      }
    }
  }

  /** @param {string} key */
  function quiet(key) {
    if (ledger.records[key]?.channel) {
      if (!waits.has(key)) {
        setDeadline(key, QUESTION_WAIT_MS);
      }
      void settle(key, false);
    }
  }

  /**
   * @param {Notice} row
   * @param {boolean} asked
   * @param {import('./halt-actions.js').HaltOutcome|null} outcome
   * @param {boolean} closed
   */
  function decide(row, asked, outcome, closed) {
    const next = { ...row };
    if (asked || outcome || closed) {
      next.watched_at = row.watch?.window?.launched_at;
      delete next.watch;
    }
    if (row.publication === 'waiting') {
      next.window = asked || !!outcome;
      next.publication = outcome ? 'cancelled' : 'publishing';
      if (next.channel) {
        next.channel = { ...next.channel, until: now() + QUESTION_WAIT_MS };
      }
      save(next);
      if (outcome) {
        quiet(next.key);
      } else {
        publish(next);
      }
    } else if (asked || outcome) {
      endBy(row, outcome ?? 'session');
    } else if (closed) {
      save(next);
    }
  }

  /**
   * A merge hold can be announced before its automatic conversation starts.
   * In production only a matching opening can take over that notice.
   *
   * @param {Notice} row
   * @param {ReturnType<typeof readQueue>} queue
   * @returns {AskingWindow|'due'|null}
   */
  function laterWindow(row, queue) {
    const { bead_id, first_requested_at, halt } = row;
    if (queue && halt) {
      const opened = haltConversation(
        queue,
        bead_id,
        halt,
        first_requested_at,
        { open: true, strict: true }
      );
      if (
        opened?.automatic &&
        opened.tmux_window &&
        opened.launched_at !== row.watched_at
      ) {
        const { tmux_window, launched_at, opening_id } = opened;
        return { tmux_window, launched_at, opening_id, fresh: true };
      }
      return row.method === 'hold' &&
        completionHoldReturnState(queue, bead_id).state === 'due'
        ? 'due'
        : null;
    }
    if (options.queue || row.method !== 'hold') {
      return null;
    }
    const opened = options.returnWindow?.(bead_id, first_requested_at);
    return opened && opened !== 'due'
      ? { ...opened, fresh: true }
      : (opened ?? null);
  }

  /**
   * @param {Notice} row
   * @param {AskingWindow} window
   * @param {ReturnType<typeof readQueue>} queue
   */
  function windowGone(row, window, queue) {
    if (!queue || window.launched_at === undefined) {
      return false;
    }
    return !Object.values(queue.interactive_sessions).some(
      (record) =>
        record.settled_at === null &&
        record.launched_at === window.launched_at &&
        record.tmux_window === window.tmux_window &&
        (window.opening_id
          ? window.opening_id === record.opening_id
          : record.bead_id === row.bead_id)
    );
  }

  /**
   * @param {string} key
   * @param {ChannelWait} watch
   * @param {AskingWindow} window
   */
  async function inspectWindow(key, watch, window) {
    const row = ledger.records[key];
    const closing = windowGone(row, window, readQueue());
    /** @type {Awaited<ReturnType<import('./worker-delivery.js').ThreadQuestions['ofWindow']>>|undefined} */
    let found = null;
    if (options.questions && (!closing || window.hub)) {
      // A stalled hub must not block the final look or later polls.
      /** @type {Promise<null>} */
      const timeout = new Promise((resolve) => {
        const timer = setTimer(() => resolve(null), RESTORED_WAIT_MS);
        timer.unref();
        polls.set(key, timer);
      });
      try {
        found = await Promise.race([
          options.questions.ofWindow(
            row.bead_id,
            window.tmux_window,
            window.hub,
            window.fresh ? undefined : (window.since ?? row.first_requested_at)
          ),
          timeout
        ]);
      } catch {
        log('window question lookup failed');
      } finally {
        stopPoll(key);
      }
    }
    const current = ledger.records[key];
    if (stopped || current?.watch !== watch || current.closed) {
      return;
    }
    const queue = readQueue();
    const outcome =
      outcomeOf(queue, current, laterThan(current)) ??
      (current.publication === 'waiting' &&
      (!options.queue || queue) &&
      moved(row.bead_id, watch.before)
        ? 'settled'
        : null);
    const asked =
      !!found &&
      (found.waiting ||
        found.posted ||
        found.questions.some(
          (id) => window.fresh || (watch.seen && !watch.seen.includes(id))
        ));
    const closed =
      closing || !!found?.closed || windowGone(current, window, queue);
    const due = current.publication === 'waiting' && now() >= watch.until;
    if (found && (!window.hub || watch.seen === null)) {
      const next = {
        ...current,
        watch: {
          ...watch,
          window: { ...window, hub: found.window },
          seen: found.questions
        }
      };
      save(next);
    }
    if (outcome || asked || closed || due) {
      decide(ledger.records[key], asked, outcome, closed);
    }
  }

  /** @param {string} key */
  async function poll(key) {
    const start = now();
    try {
      const row = ledger.records[key];
      if (row.publication === 'publishing') {
        publish(row);
      }
      const current = ledger.records[key];
      let watch = current.watch;
      if (watch && !watch.window) {
        const opened = laterWindow(current, readQueue());
        if (opened === 'due') {
          return;
        }
        if (!opened) {
          const next = { ...current };
          delete next.watch;
          save(next);
          return;
        }
        watch = { ...watch, window: opened };
        save({ ...current, watch });
      }
      if (watch?.window) {
        await inspectWindow(key, watch, watch.window);
      }
    } catch {
      log('notice decision unavailable');
    } finally {
      const row = ledger.records[key];
      if (!stopped && row && (row.watch || row.publication === 'publishing')) {
        const next =
          row.publication === 'waiting' && row.watch && start < row.watch.until
            ? Math.min(start + WINDOW_POLL_MS, row.watch.until)
            : start + WINDOW_POLL_MS;
        const timer = setTimer(() => void poll(key), Math.max(0, next - now()));
        timer.unref();
        polls.set(key, timer);
      } else {
        stopPoll(key);
      }
    }
  }

  /**
   * Send the channel post of one failure and end its wait. The notifier's own
   * once record is saved before the post leaves, so a restart between the two
   * steps repeats this without a second post.
   *
   * @param {string} key
   * @param {boolean} mention
   */
  async function settle(key, mention) {
    const row = ledger.records[key];
    if (!row?.channel || !waits.has(key)) {
      return;
    }
    endWait(key);
    try {
      await direct(row, {
        mention,
        ...(row.publication
          ? { owns_window: row.channel.owns_window === true }
          : {}),
        attempt_id: row.channel.before.attempt_id,
        key
      });
    } catch {
      log('channel notice rejected');
    }
    const current = ledger.records[key];
    if (stopped || !current?.channel) {
      return;
    }
    const settled = { ...current };
    delete settled.channel;
    try {
      save(settled);
    } catch {
      log('channel notice result unavailable');
    }
  }

  /**
   * Follow the window a merge hold opens only after it was told. Its question
   * is the one of this failure, so the wait becomes that of an opened window.
   *
   * @param {Notice & {channel:ChannelWait}} row
   * @returns {boolean} Whether that window is still about to open.
   */
  function followReturn(row) {
    if (row.method !== 'hold' || row.channel.window) {
      return false;
    }
    const opened = options.returnWindow?.(row.bead_id, row.first_requested_at);
    if (!opened || opened === 'due') {
      return opened === 'due';
    }
    const until = row.first_requested_at + WINDOW_WAIT_MS;
    saveWait(row.key, { until, window: { ...opened, fresh: true } });
    setDeadline(row.key, until - now());
    return false;
  }

  /**
   * What the hub says about one failure now: true when its question exists,
   * false when the hub took the failure in and has none, null when unknown.
   *
   * @param {string} key
   * @returns {Promise<boolean|null>}
   */
  async function asked(key) {
    const { questions } = options;
    if (!questions) {
      return null;
    }
    if (ledger.records[key].publication) {
      const answer = await questions.notice(key);
      const current = ledger.records[key];
      if (answer === false && current?.method === 'hold' && current.watch) {
        if (
          current.watch.window &&
          current.channel &&
          waits.has(key) &&
          current.watch.until > current.channel.until
        ) {
          saveWait(key, { until: current.watch.until });
          setDeadline(key, current.watch.until - now());
        }
        return null;
      }
      return answer;
    }
    // Finish the original channel-only wait of a pre-upgrade notice.
    const opening = followReturn(/** @type {any} */ (ledger.records[key]));
    const row = ledger.records[key];
    const { window, seen } = /** @type {ChannelWait} */ (row.channel);
    if (!row.window) {
      const answer = await questions.notice(key);
      if (answer || !window) {
        return answer === false && opening ? null : answer;
      }
    }
    if (!window) {
      return null;
    }
    const found = await questions.ofWindow(
      row.bead_id,
      window.tmux_window,
      window.hub
    );
    if (!found) {
      return null;
    }
    // A window that was already open can be asking since before this failure:
    // that question rang then. The hub dates nothing, so what it had already
    // ended at the first look is not this failure's.
    const known = window.fresh ? [] : seen;
    if (
      found.waiting ||
      (known !== null && found.questions.some((id) => !known.includes(id)))
    ) {
      return true;
    }
    if (!window.hub) {
      saveWait(key, {
        seen: found.questions,
        window: { ...window, hub: found.window }
      });
    }
    return null;
  }

  /** @param {string} key */
  async function check(key) {
    const row = ledger.records[key];
    const wait = waits.get(key);
    if (stopped || !row?.channel || !wait) {
      return;
    }
    const { before } = row.channel;
    /** @type {boolean|null} */
    let answer = null;
    if (!moved(row.bead_id, before)) {
      try {
        answer = await asked(key);
      } catch {
        log('thread question lookup failed');
      }
    }
    if (stopped || waits.get(key) !== wait) {
      return;
    }
    // Read again: the hub also answers "no question" for an issue that already
    // went on.
    if (answer === true || moved(row.bead_id, before)) {
      void settle(key, false);
    } else if (answer === false) {
      void settle(key, true);
    } else {
      wait.poll = setTimer(
        () => void check(key),
        ledger.records[key]?.channel?.window ? WINDOW_POLL_MS : QUESTION_POLL_MS
      );
      wait.poll.unref();
    }
  }

  /**
   * @param {string} key
   * @param {number} remaining
   */
  function setDeadline(key, remaining) {
    const wait = waits.get(key);
    if (wait?.deadline) {
      clearTimer(wait.deadline);
    }
    const deadline = setTimer(() => {
      const row = ledger.records[key];
      if (row?.channel) {
        void settle(key, !moved(row.bead_id, row.channel.before));
      }
    }, remaining);
    deadline.unref();
    if (wait) {
      wait.deadline = deadline;
    } else {
      waits.set(key, { deadline, poll: null });
    }
  }

  /**
   * @param {string} key
   * @param {number} remaining
   */
  function waitForQuestion(key, remaining) {
    setDeadline(key, remaining);
    void check(key);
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

  /**
   * What the store holds now, or null while it cannot be read. Nothing may be
   * taken for a halt that is gone then.
   */
  function readQueue() {
    try {
      return options.queue?.() ?? null;
    } catch {
      log('notice queue unreadable');
      return null;
    }
  }

  /**
   * @param {string} bead_id
   * @returns {import('./halt-actions.js').HaltFacts}
   */
  function factsOf(bead_id) {
    return options.facts?.(bead_id) ?? { repo: workspace_root };
  }

  /**
   * End one notice. How it ended is saved first and never changes, so a history
   * write that fails is repeated with the same words. The history knows the
   * event by the notice, and one written twice stands once.
   *
   * @param {Notice} row
   * @param {import('./halt-actions.js').HaltOutcome} reason
   */
  function close(row, reason) {
    /** @type {Closed} */
    const closed = row.closed ?? {
      reason,
      at: Math.max(now(), row.first_requested_at)
    };
    if (!row.closed) {
      const next = { ...row, closed };
      delete next.watch;
      save(next);
      stopPoll(row.key);
      if (waits.has(row.key)) {
        void settle(row.key, false);
      }
    }
    const written = feed.append({
      kind: 'notice_closed',
      source_event_id: 'notice_closed:' + row.key,
      bead_id: row.bead_id,
      at: closed.at,
      state: 'resolved',
      reason: closed.reason,
      refs: { notice_key: row.key }
    });
    const current = ledger.records[row.key];
    if (written.ok && current) {
      save({ ...current, closed: { ...closed, recorded: true } });
    }
  }

  /**
   * Close every notice whose halt ended. One that cannot be closed now holds no
   * other back and is looked at again.
   */
  function observe() {
    const open = Object.values(ledger.records).filter(
      (row) => asksForAction(row) && !row.closed?.recorded
    );
    const queue = !stopped && open.length > 0 ? readQueue() : null;
    if (!queue) {
      return;
    }
    for (const row of open) {
      const outcome = outcomeOf(queue, row, laterThan(row));
      if (outcome) {
        endBy(row, outcome);
      } else if (row.publication && !row.watch?.window) {
        try {
          const opened = laterWindow(row, queue);
          if (opened && opened !== 'due') {
            save({
              ...row,
              watch: {
                window: opened,
                before: row.watch?.before ?? progressOf(row.bead_id),
                until: row.first_requested_at + WINDOW_WAIT_MS,
                seen: null
              }
            });
            stopPoll(row.key);
            void poll(row.key);
          }
        } catch {
          log('notice window unavailable');
        }
      }
    }
  }

  /**
   * Only a later published request can take over a post. Pre-upgrade rows
   * have no publication field and already went to history.
   *
   * @param {Notice} row
   * @returns {Notice|null}
   */
  function laterThan(row) {
    for (const other of Object.values(ledger.records).reverse()) {
      if (other.key === row.key) {
        break;
      }
      if (
        other.bead_id === row.bead_id &&
        other.owner !== 'worker' &&
        (other.publication === undefined || other.publication === 'published')
      ) {
        return other;
      }
    }
    return null;
  }

  /**
   * How a notice ended ({@link noticeOutcome}), or null while it stands or that
   * cannot be told. That a later notice stands in for one without a mark needs
   * no queue.
   *
   * @param {import('./queue-store.js').Queue|null} queue
   * @param {Notice} row
   * @param {Pick<Notice, 'halt'>|null} newer
   * @returns {import('./halt-actions.js').HaltOutcome|null}
   */
  function outcomeOf(queue, row, newer) {
    try {
      return queue
        ? noticeOutcome(queue, row, {
            foreign: factsOf(row.bead_id).foreign,
            newer
          })
        : (row.closed?.reason ?? (newer && !row.halt ? 'replaced' : null));
    } catch {
      log('notice outcome unavailable');
      return null;
    }
  }

  /**
   * @param {Notice} row
   * @param {import('./halt-actions.js').HaltOutcome|null} reason
   */
  function endBy(row, reason) {
    if (reason === null || !asksForAction(row) || row.closed?.recorded) {
      return;
    }
    try {
      close(row, reason);
    } catch {
      log('notice close failed');
    }
  }

  /**
   * What stopped, and what it makes of the notices the issue had before. A
   * retry nobody looked at in between ends its notice only here, which is also
   * how the new one can say what became of it.
   *
   * @param {Call} call
   * @returns {{ queue:ReturnType<typeof readQueue>, fields: Pick<Notice, 'halt'|'after_retry'>, ends: { row: Notice, reason: import('./halt-actions.js').HaltOutcome|null }[] }}
   */
  function takeHalt(call) {
    const { bead_id } = call.input;
    const queue = readQueue();
    /** @type {import('./halt-actions.js').Halt|undefined} */
    let halt;
    try {
      halt = queue ? haltOf(queue, call) : undefined;
    } catch {
      log('notice halt unavailable');
    }
    const newer = ledger.continuity ? null : { halt };
    const ends = Object.values(ledger.records)
      .filter((row) => row.bead_id === bead_id && row.owner !== 'worker')
      .map((row) => ({ row, reason: outcomeOf(queue, row, newer) }));
    const last = ends.at(-1);
    const after_retry =
      queue &&
      halt &&
      last?.reason === 'retried' &&
      asksForAction(last.row) &&
      last.row.halt
        ? afterRetry(queue, last.row.halt, halt)
        : null;
    return {
      queue,
      fields: {
        ...(halt ? { halt } : {}),
        ...(after_retry ? { after_retry } : {})
      },
      ends
    };
  }

  /**
   * What a notice says and offers right now, or null for one nobody made. It
   * changes nothing. Whoever carries an action out asks again in the turn it
   * acts in, with the `owner_refusal` it read before and the forced request it
   * acts for.
   *
   * @param {string} key
   * @param {string|null} [owner_refusal]
   * @param {string} [asked_by]
   */
  function judge(key, owner_refusal = null, asked_by) {
    const notice = ledger.records[key];
    if (!notice) {
      return null;
    }
    const queue = readQueue();
    if (!queue) {
      throw new Error('notice queue unavailable');
    }
    const { bead_id } = notice;
    return {
      notice,
      queue,
      view: noticeView(queue, notice, {
        ...factsOf(bead_id),
        human_wait: options.humanWait?.(bead_id) === true,
        owner_refusal,
        asked_by,
        newer: laterThan(notice)
      })
    };
  }

  /**
   * Why a newer session keeps the actions of this notice from a person, or null.
   *
   * @param {string} key
   * @returns {Promise<string|null>}
   */
  async function refusalOf(key) {
    const notice = ledger.records[key];
    if (!notice || !options.ownerRefusal) {
      return null;
    }
    return options
      .ownerRefusal(notice.bead_id)
      .catch(() => 'session_owner_unobservable');
  }

  /**
   * What {@link judge} says, for whoever shows the notice. The owner of an issue
   * takes a read of its own, so it is asked only when there is something to take
   * away.
   *
   * @param {string} key
   */
  async function actions(key) {
    const found = judge(key);
    if (!found || found.view.actions.length === 0) {
      return found?.view ?? null;
    }
    return judge(key, await refusalOf(key))?.view ?? null;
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
    if (!ledger.continuity && !ledger.cutover?.enabled) {
      return direct(call);
    }
    /** @type {Notice} */
    let row;
    const { queue, fields, ends } = takeHalt(call);
    try {
      const { bead_id } = call.input;
      const first_requested_at = now();
      const opened = ledger.continuity
        ? responsibleWindow(call, fields.halt, queue)
        : windowOf(call);
      const window = opened !== null;
      const bridge = !!ledger.continuity || window;
      const before = progressOf(bead_id);
      const channel =
        ledger.continuity && notifier.enabled?.() !== false
          ? {
              until: first_requested_at + QUESTION_WAIT_MS,
              before,
              seen: null,
              owns_window:
                call.method === 'needs_human' &&
                !!opened?.tmux_window &&
                opened.tmux_window === call.input.conversation?.tmux_window
            }
          : undefined;
      row = {
        ...JSON.parse(JSON.stringify(call)),
        key: 'notice:' + bead_id + ':' + randomBytes(8).toString('hex'),
        bead_id,
        first_requested_at,
        deadline_at: first_requested_at + DEADLINE_MS,
        window,
        owner: bridge ? 'bridge' : null,
        owner_at: bridge ? first_requested_at : null,
        state: bridge ? 'bridge' : 'pending',
        ...(channel ? { channel } : {}),
        ...fields
      };
      if (ledger.continuity) {
        row.publication = window ? 'waiting' : 'publishing';
        if (opened || call.method === 'hold') {
          row.watch = {
            until: first_requested_at + WINDOW_WAIT_MS,
            before,
            seen: null,
            ...(opened ? { window: opened } : {})
          };
        }
      }
      save(row);
    } catch {
      // No claimant can see an unsaved key, so the approved direct path keeps
      // the live request from being lost.
      log('notice reservation failed');
      if (ledger.continuity) {
        return Promise.resolve();
      }
      return direct(call);
    }
    // End actual retries now. Replacement waits for publish().
    for (const { row: earlier, reason } of ends) {
      endBy(earlier, reason);
    }
    if (row.publication) {
      void poll(row.key);
      // The disabled notifier still marks the failure seen.
      return row.channel ? Promise.resolve() : direct(call);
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
    if (row.publication === 'waiting' || row.publication === 'publishing') {
      void poll(row.key);
      continue;
    }
    if (row.state === 'sending') {
      try {
        save({ ...row, state: 'unknown' });
      } catch {
        log('notice recovery failed');
      }
    } else if (row.owner === null) {
      if (ledger.continuity) {
        claimFor(row.key, 'bridge');
      } else {
        schedule(row);
      }
    }
    if (row.watch) {
      void poll(row.key);
    }
    if (row.channel && (row.closed || (row.publication && row.window))) {
      quiet(row.key);
    } else if (row.channel) {
      waitForQuestion(
        row.key,
        Math.max(row.channel.until - now(), RESTORED_WAIT_MS)
      );
    }
  }

  return {
    notifier: wrapped,
    getCutover,
    setBoundary,
    reconciled,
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
    observe,
    actions,
    judge,
    refusalOf,
    /**
     * Look at the open notices now and after every change of the queue. Changes
     * of one turn are looked at once.
     *
     * @param {(listener:()=>void)=>(()=>void)} subscribe
     */
    start(subscribe) {
      leave?.();
      leave = subscribe(() => {
        if (look_due) {
          return;
        }
        look_due = true;
        queueMicrotask(() => {
          look_due = false;
          observe();
        });
      });
      observe();
    },
    stop() {
      stopped = true;
      leave?.();
      leave = null;
      for (const timer of timers.values()) {
        clearTimer(timer);
      }
      timers.clear();
      for (const key of polls.keys()) {
        stopPoll(key);
      }
      for (const key of [...waits.keys()]) {
        endWait(key);
      }
    }
  };
}
