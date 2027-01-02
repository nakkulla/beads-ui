import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isDiscordThread } from '../../app/protocol.js';
import { latestImplementationAttempts } from '../../app/utils/active-attempts.js';
import contract from '../../generated/contracts/worker-continuity.json' with { type: 'json' };
import {
  createHaltReplies,
  isHaltAnswer,
  refusedAnswer
} from './halt-actions-reply.js';
import { hubAttemptDirectory, readHubRecord } from './hub-attempt.js';
import { isNoticeKey } from './notice-owner.js';
import { resolutionMatches, windowKey } from './repo-resolution.js';
import { workspaceSlug, workspaceStateDir } from './state-paths.js';
import {
  privateDirectory,
  privateRecord,
  savePrivate
} from './verification-queue.js';
import { createWindowRequests } from './window-request.js';

/** @typedef {import('./worker-session.js').WorkerHub} WorkerHub */
/** @typedef {import('./notice-owner.js').Boundary} Boundary */
/** @typedef {ReturnType<typeof import('./queue-store.js').createQueueStore>} QueueStore */

/**
 * @param {string} executable
 * @param {string[]} args
 * @param {string} [body]
 * @returns {Promise<any>}
 */
function command(executable, args, body = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      { timeout: 15000, maxBuffer: 1024 * 1024 },
      (error, out) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          // Discord snowflakes exceed JavaScript's exact integer range.
          resolve(
            JSON.parse(
              out.replace(
                /("(?:thread|guild|discord|mention|user|reply)_id"\s*:\s*)(\d+)/g,
                '$1"$2"'
              )
            )
          );
        } catch (err) {
          reject(err);
        }
      }
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(body);
  });
}

/** @type {WorkerHub} */
export async function workerHub(operation, payload) {
  const executable = path.join(os.homedir(), 'bin', 'session-hub');
  if (operation === 'capabilities') {
    return command(executable, [operation]);
  }
  if (operation === 'answer-evidence' || operation === 'declaration') {
    return command(executable, [
      ...(operation === 'declaration'
        ? ['provenance', operation, payload.session_id]
        : [operation, payload.session_id, '--agent', payload.agent]),
      '--transcript',
      payload.file
    ]);
  }
  if (operation === 'owner-answer') {
    return command(
      'python3',
      ['-I', '-B', path.join(import.meta.dirname, 'worker-reply.py')],
      JSON.stringify(payload)
    );
  }
  if (operation === 'inspect') {
    return command(executable, [
      operation,
      payload.session_id,
      ...(payload.request ? ['--request', payload.request] : [])
    ]);
  }
  if (['find', 'lookup', 'get', 'details'].includes(operation)) {
    return command(
      executable,
      ['delivery', operation],
      JSON.stringify({ consumer: 'discord', ...payload })
    );
  }
  const body = JSON.stringify({ ...payload, version: 1 });
  if (Buffer.byteLength(body) > 65536) {
    throw new Error('worker_request_too_large');
  }
  if (/^worker-restored (inspect|close|status)$/u.test(operation)) {
    return command(executable, operation.split(' '), body);
  }
  return command(executable, ['worker', operation], body);
}

/**
 * The local close-only extension does not change Worker continuity.
 *
 * @param {WorkerHub} hub
 * @param {string} agent
 */
export async function supportsRestoredWindow(hub, agent) {
  return (await restoredWindowSupport(hub, agent)).basic;
}

/** @param {WorkerHub} hub
 * @param {string} agent
 */
export async function restoredWindowSupport(hub, agent) {
  const capabilities = await hub('capabilities', {});
  const restored = capabilities?.worker_restored;
  const basic =
    capabilities?.ok === true &&
    capabilities.protocol === 1 &&
    Array.isArray(capabilities.operations) &&
    capabilities.operations.includes('worker-restored') &&
    restored?.version === 1 &&
    Array.isArray(restored.agents) &&
    restored.agents.includes(agent) &&
    Array.isArray(restored.operations) &&
    ['inspect', 'close', 'status'].every((operation) =>
      restored.operations.includes(operation)
    );
  return {
    basic,
    completed:
      basic &&
      ['codex', 'claude'].includes(agent) &&
      restored.completed_evidence === 1
  };
}

async function relayStatus() {
  const root = path.join(os.homedir(), '.hermes');
  const result = await command('python3', [
    '-B',
    path.join(root, 'profiles/dev/plugins/relay-watch/delivery.py'),
    'status',
    '--root',
    root
  ]);
  return result.worker_continuity;
}

/** @param {WorkerHub} hub */
export async function probeWorker(hub) {
  const capabilities = await hub('capabilities', {});
  if (
    contract.schema_version !== 1 ||
    !capabilities.ok ||
    capabilities.protocol !== 1 ||
    capabilities.delivery?.version !== 1 ||
    !isDeepStrictEqual(
      capabilities.worker_continuity,
      contract.worker_continuity
    )
  ) {
    return null;
  }
  const probe = await hub('probe', {});
  return probe.ok &&
    probe.version === 1 &&
    probe.ready === true &&
    Array.isArray(probe.agents)
    ? probe.agents
    : null;
}

/** Why an answer to a notice is turned away before anything is looked at. */
const UNCONFIRMED = '이 답은 버튼으로 확인되지 않아 실행하지 않았습니다.';

/** @param {any} state
 * @param {Boundary} saved
 */
function sameBoundary(state, saved) {
  return ['workspace_id', 'history_seq', 'hub_seq', 'epoch'].every(
    (key) => state?.[key] === /** @type {any} */ (saved)[key]
  );
}

/**
 * @param {{root_dir:string,owner:ReturnType<typeof import('./notice-owner.js').createNoticeOwner>,hub:WorkerHub,feed:ReturnType<typeof import('./history-feed.js').createHistoryFeed>,relay?:()=>Promise<any>}} deps
 */
export function createDeliveryTransition(deps) {
  const { root_dir, owner, hub, feed, relay = relayStatus } = deps;
  /** @type {Promise<boolean>|null} */
  let active = null;
  const status = () => hub('delivery-status', { root_dir });
  /**
   * @param {'check'|'freeze'|'prepare'} action
   * @param {boolean} [recovered]
   * @returns {Promise<boolean>}
   */
  async function update(action, recovered = false) {
    const prior = owner.getCutover().continuity;
    const state = await status();
    if (
      state?.ok !== true ||
      state.version !== 1 ||
      !state.epoch ||
      !Number.isSafeInteger(state.cursor) ||
      state.cursor < 0
    ) {
      return false;
    }
    if (
      prior &&
      (prior.epoch !== state.epoch ||
        (state.mode !== 'legacy' && !sameBoundary(state, prior)))
    ) {
      return false;
    }
    if (!prior && state.mode !== 'legacy') {
      return false;
    }
    if (
      action === 'freeze' ||
      (prior?.state === 'frozen' && action !== 'prepare')
    ) {
      if (!prior || !sameBoundary(state, prior)) {
        return false;
      }
      const frozen = { ...prior, state: 'frozen' };
      owner.setBoundary(frozen);
      if (state.mode !== 'frozen') {
        await hub('rollback', frozen).catch(() => null);
      }
      const readback = await status();
      return readback.mode === 'frozen' && sameBoundary(readback, prior);
    }
    if (prior && state.mode === 'discord_only') {
      if (prior.state === 'frozen') {
        return false;
      }
      if (prior.state !== 'active') {
        owner.setBoundary({ ...prior, state: 'active' });
      }
      return true;
    }
    if (
      (state.mode !== 'legacy' &&
        !(
          state.mode === 'frozen' &&
          prior &&
          (prior.state === 'prepared' || action === 'prepare')
        )) ||
      (state.mode === 'legacy' && prior?.state === 'frozen') ||
      prior?.state === 'active' ||
      !state.bridge_connected ||
      !owner.reconciled()
    ) {
      return false;
    }
    const live = await relay();
    const now = Date.now() / 1000;
    const fresh = (/** @type {number} */ at) => now >= at && now - at < 30;
    if (
      live?.version !== 1 ||
      !Number.isSafeInteger(live.pid) ||
      live.pid <= 0 ||
      !fresh(live.at) ||
      !live.workspaces?.some(
        (/** @type {any} */ item) =>
          item.root_dir === root_dir &&
          item.epoch === state.epoch &&
          item.mode === state.mode &&
          (state.mode === 'legacy' || (prior && sameBoundary(item, prior))) &&
          fresh(item.at)
      )
    ) {
      return false;
    }
    const page = feed.read({ after: feed.lastSeq() });
    if (
      !recovered &&
      'recovery_pending' in page &&
      page.recovery_pending &&
      !page.loss
    ) {
      // One read covers a few issues. Waiting a minute for each part would keep
      // a large workspace on the old route long after every restart. The hub
      // and relay evidence above may expire meanwhile, so judge it all again.
      await feed.recover();
      return update(action, true);
    }
    if (
      page.reset ||
      page.loss ||
      page.gaps.length ||
      ('recovery_pending' in page && page.recovery_pending) ||
      !owner.reconciled()
    ) {
      return false;
    }
    const boundary = {
      version: 1,
      root_dir,
      workspace_id: workspaceSlug(root_dir),
      state: 'prepared',
      epoch: state.epoch,
      history_seq: prior?.history_seq ?? feed.lastSeq(),
      hub_seq:
        state.mode === 'frozen'
          ? (prior?.hub_seq ?? state.cursor)
          : state.cursor,
      relay_connected: true,
      reconciled: true
    };
    owner.setBoundary(boundary);
    await hub('cutover', boundary).catch(() => null);
    const confirmed = await status();
    if (
      !confirmed.ok ||
      confirmed.mode !== 'discord_only' ||
      !sameBoundary(confirmed, boundary)
    ) {
      return false;
    }
    owner.setBoundary({ ...boundary, state: 'active' });
    return true;
  }
  /** @param {'check'|'freeze'|'prepare'} [action] */
  function reconcile(action = 'check') {
    if (active) {
      return active;
    }
    active = update(action)
      .catch(() => false)
      .finally(() => {
        active = null;
      });
    return active;
  }
  async function freeze() {
    if (active) {
      await active;
    }
    return reconcile('freeze');
  }
  async function prepare() {
    if (active) {
      await active;
    }
    return reconcile('prepare');
  }
  return { reconcile, freeze, prepare };
}

/** @param {any[]} events */
export function discordDelivery(events) {
  const recent = events.filter((item) => item.delivery_mode === 'discord_only');
  const event =
    recent.find((item) => item.answer === 'waiting') ||
    recent.find((item) => item.discord !== 'skipped');
  if (!event) {
    return null;
  }
  const url =
    event.thread_state === 'linked' && isDiscordThread(event.url)
      ? event.url
      : null;
  const state =
    event.discord === 'unknown' ||
    event.mention === 'unknown' ||
    event.thread_state === 'unknown'
      ? 'unknown'
      : event.undelivered ||
          event.discord === 'failed' ||
          event.mention === 'failed'
        ? 'failed'
        : event.discord === 'sent'
          ? 'sent'
          : 'pending';
  return { state, ...(url ? { url } : {}) };
}

/** @typedef {ReturnType<typeof createThreadQuestions>} ThreadQuestions */
/** @typedef {{bead_id:string,tmux_window?:string|null,pane_id?:string|null,session_id?:string|null,attempt_id?:string|null,startup_fingerprint?:string,startup_event?:string}} ThreadWindow */
/**
 * Question events, still open or already ended, and whether one waits now.
 *
 * @typedef {{questions:string[],waiting:boolean}} Asked
 */
/** @typedef {{id:string,subject:string|null}} HubWindow */

/**
 * What the issue threads already ask (UI-r7q6 "스레드에 질문 글이 있는지
 * 가리는 법"). Read-only, and every method rejects when the hub gives no usable
 * answer: a caller must not read that as "no question".
 *
 * @param {{root_dir:string,hub?:WorkerHub,windowSubject?:(tmux_window:string)=>string|null,windowRecord?:(tmux_window:string)=>ThreadWindow|null}} deps
 * `windowSubject` names what the hub files a conversation window under: a
 * shared repository failure's window belongs to no single issue.
 * `windowRecord` is the open conversation window of that name.
 */
export function createThreadQuestions({
  root_dir,
  hub = workerHub,
  windowSubject,
  windowRecord
}) {
  /**
   * @param {any} query
   * @returns {Promise<any[]>}
   */
  async function events(query) {
    const result = await hub('delivery-status', { root_dir, ...query });
    if (result?.ok !== true || !Array.isArray(result.events)) {
      throw new Error('delivery_status_unavailable');
    }
    return result.events.filter(
      (/** @type {any} */ event) => event.delivery_mode === 'discord_only'
    );
  }

  /** @param {string|null} [tmux_window] */
  const subjectOf = (tmux_window) =>
    (tmux_window && windowSubject?.(tmux_window)) || null;

  /**
   * Every event of one issue and of the subject its window is filed under.
   *
   * @param {string} bead_id
   * @param {string|null} [subject]
   */
  async function eventsOf(bead_id, subject) {
    const listed = await Promise.all(
      [...new Set([bead_id, subject ?? bead_id])].map((id) =>
        events({ bead_id: id })
      )
    );
    return listed.flat();
  }

  /**
   * @param {any[]} listed
   * @returns {Asked}
   */
  function questionsIn(listed) {
    const asked = listed.filter(
      (event) =>
        event.answer === 'waiting' ||
        (event.discord === 'sent' && !!event.answer)
    );
    return {
      questions: asked.map((event) => event.id),
      waiting: asked.some((event) => event.answer === 'waiting')
    };
  }

  /**
   * The hub window a conversation record stands for, or null. A started
   * session is matched through its own terminal. A window still on its startup
   * screen has no session yet, so it is matched as the issue's only open window
   * whose opening names the same attempt, or none for a conversation window.
   *
   * @param {ThreadWindow} record
   * @param {any[]} listed
   * @returns {Promise<string|null>}
   */
  async function windowIdOf(record, listed) {
    if (record.session_id) {
      const bound = await hub('inspect', {
        session_id: record.session_id
      }).catch(() => null);
      if (bound?.ok) {
        const { pane_id, socket, terminal } = bound;
        if (pane_id !== record.pane_id || !socket || !terminal) {
          return null;
        }
        const found = await hub('find', { socket, terminal });
        return (found?.ok && found.window_id) || null;
      }
    }
    const closed = new Set(
      listed
        .filter((event) => event.kind === 'closed')
        .map((event) => event.window_id)
    );
    const open = listed.filter(
      (event) =>
        event.kind === 'opened' &&
        !closed.has(event.window_id) &&
        (event.attempt_id ?? null) === (record.attempt_id ?? null)
    );
    return open.length === 1 ? open[0].window_id : null;
  }

  return {
    /**
     * Whether a notice without a window became a question. Null while the hub
     * has not taken the notice in yet; false once it did and found nothing to
     * ask.
     *
     * @param {string} key
     * @returns {Promise<boolean|null>}
     */
    async notice(key) {
      const [event] = await events({
        source_event_id: 'notice_request:' + key
      });
      if (!event || event.answer === undefined) {
        return null;
      }
      return event.answer !== null;
    },
    /**
     * Every question of one issue, whichever window asked it.
     *
     * @param {string} bead_id
     * @returns {Promise<Asked>}
     */
    async ofIssue(bead_id) {
      return questionsIn(await eventsOf(bead_id));
    },
    /**
     * The questions of the conversation window with this name. `known` is the
     * window an earlier look found: its hub id still finds a question that was
     * answered before the window closed.
     *
     * @param {string} bead_id
     * @param {string|null} tmux_window
     * @param {HubWindow|null} [known]
     * @param {number} [since] - Count posts of an existing attempt after its stop.
     * @returns {Promise<(Asked & {window:HubWindow,closed:boolean,posted:boolean})|null>} Null while the hub
     * shows no such window.
     */
    async ofWindow(bead_id, tmux_window, known = null, since) {
      const subject = known?.subject ?? subjectOf(tmux_window);
      const record = tmux_window ? windowRecord?.(tmux_window) : null;
      const listed = await eventsOf(bead_id, subject);
      const id = known?.id ?? (record && (await windowIdOf(record, listed)));
      if (!id) {
        return null;
      }
      const own = listed.filter((event) => event.window_id === id);
      // delivery-status exposes the Discord snowflake but no event time.
      const asked = questionsIn(own);
      const questions = new Set(asked.questions);
      let posted = false;
      if (since !== undefined) {
        for (const event of own) {
          if (
            !questions.has(event.id) ||
            !/^\d{17,20}$/.test(event.discord_id)
          ) {
            continue;
          }
          if (
            Number(BigInt(event.discord_id) >> 22n) + 1420070400000 >=
            since
          ) {
            posted = true;
          } else {
            questions.delete(event.id);
          }
        }
      }
      return {
        window: { id, subject },
        questions: [...questions],
        waiting: asked.waiting,
        posted,
        closed:
          own.some((event) => event.kind === 'closed') ||
          (!!windowRecord && !!tmux_window && !record)
      };
    },
    /**
     * Whether the thread is waiting for an answer to a question of this very
     * window.
     *
     * @param {ThreadWindow} record
     * @returns {Promise<boolean>}
     */
    async window(record) {
      if (record.startup_event) {
        const listed = await events({ id: record.startup_event });
        return listed.some(
          (event) =>
            event.id === record.startup_event &&
            event.kind === 'trust' &&
            event.answer === 'waiting' &&
            event.attempt_id === record.attempt_id &&
            event.bead_id === record.bead_id &&
            (event.worker_startup
              ? event.worker_startup === record.startup_fingerprint
              : !!record.session_id &&
                event.session_id === record.session_id) &&
            ['sent', 'unknown', 'sending'].includes(event.discord)
        );
      }
      const listed = await eventsOf(
        record.bead_id,
        subjectOf(record.tmux_window)
      );
      const waiting = listed.filter(
        (event) =>
          event.answer === 'waiting' &&
          (!record.startup_fingerprint ||
            (event.kind === 'trust' &&
              event.worker_startup === record.startup_fingerprint &&
              ['sent', 'unknown', 'sending'].includes(event.discord)))
      );
      if (waiting.length === 0) {
        return false;
      }
      const window_id = await windowIdOf(record, listed);
      return (
        window_id !== null &&
        waiting.some((event) => event.window_id === window_id)
      );
    }
  };
}

/**
 * `halts` starts what a person chose on a notice in its issue thread
 * (UI-n22x); without it such an answer is turned away.
 *
 * @param {{root_dir:string,store:QueueStore,feed:ReturnType<typeof import('./history-feed.js').createHistoryFeed>,owner:ReturnType<typeof import('./notice-owner.js').createNoticeOwner>,hub?:WorkerHub,changed?:()=>void,halts?:import('./halt-actions-run.js').HaltPorts,answer_wait_ms?:number}} deps
 */
export function createWorkerDelivery(deps) {
  const { root_dir, store, feed, owner, hub = workerHub } = deps;
  const windows = createWindowRequests({
    root_dir,
    store,
    hub,
    boundary: () => owner.getCutover().continuity
  });
  const transition = createDeliveryTransition({ root_dir, feed, owner, hub });
  const directory = path.join(workspaceStateDir(root_dir), 'worker-delivery');
  const position = path.join(directory, 'history.json');
  /** @type {((id:string,input:import('./worker-session.js').Intent)=>Promise<{ok:boolean,reason?:string}>)|null} */
  let respond = null;
  const halts = deps.halts
    ? createHaltReplies({
        owner,
        ports: deps.halts,
        fileOf: replyFile,
        answer_wait_ms: deps.answer_wait_ms
      })
    : null;
  const state = () => owner.getCutover().continuity?.state;
  /** @param {any} query */
  const delivery = (query) => hub('delivery-status', { root_dir, ...query });
  /** @param {string} runner */
  async function ready(runner) {
    const agents = (await probeWorker(hub).catch(() => null)) || [];
    if (!agents.includes(runner)) {
      return false;
    }
    return (await transition.reconcile()) && state() === 'active';
  }
  /** @param {any} data */
  function question(data) {
    const found =
      typeof data.failure_id === 'string' &&
      /^[0-9a-f]{64}$/.test(data.failure_id)
        ? privateRecord(path.join(directory, data.failure_id))
        : null;
    const queue = store.snapshot(root_dir);
    const active =
      queue.repo_resolutions?.[found?.kind === 'verify' ? 'verify' : 'deploy']
        ?.active;
    const record = queue.interactive_sessions[found?.key];
    const pending =
      !!found &&
      !!record &&
      active?.opening_id === found.opening_id &&
      active?.session_id === found.binding.session_id &&
      active?.item.id === found.item_id &&
      active?.item.pin === found.pin &&
      resolutionMatches(queue, record) &&
      record.turn_state === 'question' &&
      [
        'operation',
        'failure_id',
        'window_id',
        'session_id',
        'generation'
      ].every((key) => String(found.binding[key]) === String(data[key]));
    return {
      ...found?.binding,
      call_id: found?.question_id,
      pending,
      owner: pending ? 'bridge' : null
    };
  }
  async function observeOperations() {
    const queue = store.snapshot(root_dir);
    for (const [key, record] of Object.entries(queue.interactive_sessions)) {
      if (
        !record.shared_kind ||
        record.turn_state !== 'question' ||
        !record.session_id ||
        !resolutionMatches(queue, record)
      ) {
        continue;
      }
      const opening = queue.repo_resolutions[record.shared_kind]?.active;
      if (!opening?.item.beads.length) {
        continue;
      }
      const bound = await hub('inspect', { session_id: record.session_id });
      if (
        !bound?.ok ||
        bound.session_id !== record.session_id ||
        bound.pane_id !== record.pane_id ||
        !bound.socket ||
        !bound.terminal ||
        !bound.question_id ||
        !Number.isSafeInteger(bound.generation)
      ) {
        continue;
      }
      const { socket, terminal, session_id, generation, question_id } = bound;
      const found = await hub('find', {
        socket,
        terminal,
        session_id,
        generation
      });
      if (!found?.ok || !found.window_id) {
        continue;
      }
      const { window_id } = found;
      const { event } = await hub('lookup', { window_id, key: 'opened' });
      if (
        !event ||
        event.worker?.root_dir !== root_dir ||
        event.worker.role !== 'resolve' ||
        event.worker.bead_id !== windowKey(record) ||
        event.window_id !== window_id
      ) {
        continue;
      }
      const operation = opening.item.operation_id || opening.opening_id;
      const failure_id = createHash('sha256')
        .update(
          JSON.stringify([
            operation,
            opening.opening_id,
            opening.item.id,
            opening.item.pin
          ])
        )
        .digest('hex');
      const binding = {
        operation,
        failure_id,
        window_id,
        session_id,
        generation
      };
      privateDirectory(directory);
      savePrivate(
        path.join(directory, failure_id),
        {
          binding,
          key,
          kind: record.shared_kind,
          question_id,
          item_id: opening.item.id,
          pin: opening.item.pin,
          opening_id: opening.opening_id
        },
        true
      );
      const original = question(binding);
      if (!original.pending || original.call_id !== question_id) {
        continue;
      }
      feed.record({
        kind: 'operation_question',
        state: 'bridge',
        source_event_id: 'question:' + failure_id,
        operation,
        window_id,
        session_id,
        generation,
        call_id: question_id,
        refs: {
          failure_id,
          issue_ids: opening.item.beads,
          public_reason:
            record.shared_kind === 'deploy'
              ? 'deployment_failed'
              : 'verification_failed'
        }
      });
    }
  }
  // The relay and Worker may present the same page. The hub compares the
  // original history and stores each source id once, even after a lost ACK.
  async function ingest() {
    const boundary = owner.getCutover().continuity;
    if (!boundary || boundary.state !== 'active') {
      return;
    }
    const saved = privateRecord(position);
    if (
      saved &&
      (!sameBoundary(saved, boundary) ||
        !Number.isSafeInteger(saved.after) ||
        saved.after < boundary.history_seq)
    ) {
      return;
    }
    const after = saved?.after ?? boundary.history_seq;
    const page = feed.read({ after, limit: 80 });
    if (page.reset || page.gaps.length || page.loss || !page.events.length) {
      return;
    }
    const events = page.events.slice();
    while (
      events.length &&
      Buffer.byteLength(
        JSON.stringify({ version: 1, root_dir, after, events })
      ) > 65536
    ) {
      events.pop();
    }
    const last = events.at(-1);
    if (!last || last.seq !== after + events.length) {
      return;
    }
    const accepted = await hub('ingest', { root_dir, after, events });
    if (
      accepted?.ok === true &&
      accepted.version === 1 &&
      accepted.source_event_id === last.source_event_id &&
      accepted.next_cursor === last.seq
    ) {
      privateDirectory(directory);
      savePrivate(position, { ...boundary, after: last.seq });
    }
  }
  let cursor = 0;
  async function update() {
    if (!state() || state() === 'prepared') {
      const agents = await probeWorker(hub).catch(() => null);
      if (
        !contract.worker_continuity.agents.some((agent) =>
          agents?.includes(agent)
        )
      ) {
        return;
      }
      await transition.reconcile();
    }
    if (state() !== 'active') {
      return;
    }
    const connected = await transition.reconcile();
    if (connected && state() === 'active') {
      await observeOperations().catch(() => {});
      await ingest().catch(() => {});
    }
    const queue = store.snapshot(root_dir);
    const live = [
      ...latestImplementationAttempts(queue.attempts).values()
    ].filter(
      (a) =>
        !a.withdrawn &&
        ([
          'running',
          'paused',
          'waiting',
          'parked',
          'failed',
          'needs_human'
        ].includes(a.status || '') ||
          queue.pr_wait.some((p) => p.bead_id === a.bead_id))
    );
    let changed = false;
    for (let n = 0; n < Math.min(live.length, 8); n++) {
      const attempt = live[cursor++ % live.length];
      const result = connected
        ? await delivery({ bead_id: attempt.bead_id }).catch(() => null)
        : null;
      const info =
        result?.ok && Array.isArray(result.events)
          ? (discordDelivery(result.events) ??
            (attempt.continuity?.question ? { state: 'unknown' } : null))
          : { state: 'unknown' };
      const current = latestImplementationAttempts(
        store.snapshot(root_dir).attempts
      ).get(attempt.bead_id);
      if (current?.attempt_id !== attempt.attempt_id) {
        continue;
      }
      if (
        info?.state === 'unknown' &&
        current?.discord_delivery?.url &&
        !info.url
      ) {
        info.url = current.discord_delivery.url;
      }
      if (
        info &&
        current &&
        !isDeepStrictEqual(info, current.discord_delivery)
      ) {
        const saved = store.updateAttempt(root_dir, {
          attempt_id: attempt.attempt_id,
          patch: { discord_delivery: info }
        });
        changed ||= saved.ok;
      }
    }
    if (changed) {
      deps.changed?.();
    }
  }
  /** @type {Promise<void>|null} */
  let refreshing = null;
  function refresh() {
    refreshing ??= update().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }
  /**
   * What names one answer to an event: Discord's own reply, or the receipt the
   * hub gave a Telegram answer. Every response repeats it.
   *
   * @param {any} data
   * @returns {Record<string, any>}
   */
  function replyName({ event_id, reply_id, channel, receipt }) {
    return channel === 'telegram'
      ? { event_id, channel, receipt }
      : { event_id, reply_id };
  }
  /**
   * The reference the hub checks before it sends the answer.
   *
   * @param {any} data
   */
  function replyEvidence({ event_id, reply_id, channel, receipt }) {
    return channel === 'telegram'
      ? 'telegram:' + receipt
      : event_id + ':' + reply_id;
  }
  /** @param {any} data */
  function replyFile(data) {
    return path.join(
      workspaceStateDir(root_dir),
      'worker-replies',
      createHash('sha256')
        .update(JSON.stringify(Object.values(replyName(data))))
        .digest('hex')
    );
  }
  /** @param {any} data */
  function replyIdentity(data) {
    const fields = [
      'root_dir',
      'event_id',
      'reply_id',
      'action_key',
      'key',
      'bead_id',
      'attempt_id',
      'window_id',
      'generation',
      'session_id',
      'operation',
      'failure_id',
      'question_state',
      'message_id',
      'thread_id',
      'user_id',
      'text',
      // Receipts of Discord replies on disk keep the digest they were given.
      ...(data.channel === 'telegram' ? ['channel', 'receipt'] : []),
      ...(isNoticeKey(data.key) ? ['action'] : [])
    ];
    return createHash('sha256')
      .update(JSON.stringify(fields.map((key) => data[key] ?? null)))
      .digest('hex');
  }
  /**
   * What the hub's status lookup reads, whichever form the answer took.
   *
   * @param {any} data
   */
  async function receiptStatus(data) {
    if (Object.hasOwn(data, 'click_id')) {
      return windows.dialogStatus(data);
    }
    return data.channel === 'discord' && Object.hasOwn(data, 'receipt')
      ? windows.textStatus(data)
      : replyStatus(data);
  }
  /** @param {any} data */
  function replyStatus(data) {
    const name = replyName(data);
    const file = replyFile(data);
    const receipt = privateRecord(file);
    if (
      receipt &&
      data.text !== undefined &&
      receipt.binding !== replyIdentity(data)
    ) {
      return {
        ...name,
        ...(receipt.click ? refusedAnswer(UNCONFIRMED) : { accepted: false })
      };
    }
    if (!receipt || !isDeepStrictEqual(replyName(receipt), name)) {
      return null;
    }
    if (receipt.click) {
      return halts ? { ...name, ...halts.status(file) } : name;
    }
    if (receipt.attempt_id) {
      const row = readHubRecord(
        hubAttemptDirectory(root_dir, receipt.attempt_id),
        'control.json',
        receipt.attempt_id
      );
      const ref = replyEvidence(receipt);
      // A Telegram decision is stored only during a pause, so it stays accepted
      // after the resume. The hub sends no answer it does not know as accepted.
      if (
        row?.answer_ref === ref ||
        (row?.decision?.evidence_ref === ref &&
          (row.paused || name.channel === 'telegram'))
      ) {
        const accepted = { ...name, accepted: true };
        savePrivate(file, { ...accepted, binding: receipt.binding });
        return accepted;
      }
      if (row?.refused_answer_ref === ref) {
        const refused = { ...name, accepted: false };
        savePrivate(file, { ...refused, binding: receipt.binding });
        return refused;
      }
      return name;
    }
    return {
      ...name,
      ...(typeof receipt.accepted === 'boolean'
        ? { accepted: receipt.accepted }
        : {})
    };
  }
  /**
   * What became of the hub's reservation for a stored Telegram answer. One
   * that ended can no longer be sent, and its receipt says so from then on.
   *
   * @param {any} decision
   * @returns {Promise<'accepted'|'ended'|'unknown'>}
   */
  async function reservation(decision) {
    const { event_id } = decision;
    const result = await delivery({ id: event_id }).catch(() => null);
    const event = result?.ok
      ? result.events?.find((/** @type {any} */ item) => item.id === event_id)
      : null;
    if (!event) {
      return 'unknown';
    }
    const held =
      event.reply_channel === decision.channel &&
      event.reply_receipt === decision.receipt;
    if (held && ['accepted', 'unknown'].includes(event.reply)) {
      return event.reply;
    }
    const file = replyFile(decision);
    const receipt = privateRecord(file);
    if (receipt) {
      savePrivate(file, {
        ...replyName(decision),
        accepted: false,
        binding: receipt.binding
      });
    }
    return 'ended';
  }
  /**
   * @param {any} data
   * @param {any} event
   */
  async function answerExisting(data, event) {
    const { event_id, reply_id, session_id, generation, window_id } = data;
    const refused = { event_id, reply_id, accepted: false };
    const original =
      data.failure_id && question(data).pending
        ? privateRecord(path.join(directory, data.failure_id))
        : null;
    const call_id = original?.question_id || data.key;
    if (
      !call_id ||
      !session_id ||
      !window_id ||
      !Number.isSafeInteger(generation) ||
      (data.failure_id &&
        (!original ||
          event.call_id !== original.question_id ||
          !event.call_id ||
          event.operation !== data.operation ||
          event.failure_id !== data.failure_id))
    ) {
      return refused;
    }
    const [bound, capabilities] = await Promise.all([
      hub('inspect', { session_id, request: call_id }),
      hub('capabilities', {})
    ]);
    if (
      !bound?.ok ||
      bound.control !== 'steerable' ||
      bound.session_id !== session_id ||
      bound.generation !== generation ||
      bound.question_id !== call_id ||
      bound.consumed ||
      !bound.pane_id ||
      !bound.socket ||
      !bound.terminal ||
      !capabilities?.ok ||
      !capabilities.release ||
      (data.question_state === 'closed_unanswered' &&
        (bound.agent !== 'codex' || original))
    ) {
      return refused;
    }
    const window = await hub('find', {
      socket: bound.socket,
      terminal: bound.terminal,
      session_id,
      generation
    });
    if (!window?.ok || window.window_id !== window_id) {
      return refused;
    }
    const queue = store.snapshot(root_dir);
    const matches = Object.entries(queue.interactive_sessions).filter(
      ([key, record]) =>
        record.state === 'live' &&
        record.settled_at === null &&
        record.pane_id === bound.pane_id &&
        record.session_id === session_id &&
        record.provider === bound.agent &&
        (original
          ? key === original.key && question(data).pending
          : !record.shared_kind &&
            record.bead_id === data.bead_id &&
            (!data.attempt_id || record.attempt_id === data.attempt_id))
    );
    if (matches.length !== 1) {
      return refused;
    }
    if (windows.blocked(data)) {
      return refused;
    }
    const file = replyFile(data);
    privateDirectory(path.dirname(file));
    const binding = replyIdentity(data);
    if (!savePrivate(file, { event_id, reply_id, binding }, true)) {
      return replyStatus(data);
    }
    const response = await hub('owner-answer', {
      event_id,
      session_id,
      generation,
      call_id,
      pane_id: bound.pane_id,
      release: capabilities.release,
      key: data.key,
      question_state: data.question_state,
      message_id: data.message_id,
      thread_id: data.thread_id,
      choice: data.text
    }).catch(() => null);
    if (typeof response?.accepted !== 'boolean') {
      return { event_id, reply_id };
    }
    const result = { event_id, reply_id, accepted: response.accepted };
    savePrivate(file, { ...result, binding });
    return result;
  }
  /** @param {any} data */
  async function reply(data) {
    if (Object.hasOwn(data, 'decision')) {
      return windows.admitDialog(data);
    }
    if (data.channel === 'discord' && Object.hasOwn(data, 'receipt')) {
      return windows.admit(data);
    }
    if (Object.hasOwn(data, 'answer_kind')) {
      return { ...replyName(data), accepted: false };
    }
    const { event_id, reply_id, attempt_id, receipt } = data;
    const telegram = data.channel === 'telegram';
    // An answer to a notice has no window behind it, and nobody to hand it to.
    const halted = isNoticeKey(data.key);
    const name = replyName(data);
    const refused = {
      ...name,
      ...(halted ? refusedAnswer(UNCONFIRMED) : { accepted: false })
    };
    const boundary = owner.getCutover().continuity;
    if (
      (halted ? !halts || telegram || !isHaltAnswer(data) : !respond) ||
      data.root_dir !== root_dir ||
      boundary?.state !== 'active' ||
      !['open', 'closed_unanswered'].includes(data.question_state) ||
      typeof event_id !== 'string' ||
      !event_id ||
      typeof data.text !== 'string' ||
      !data.text.trim() ||
      data.text.length > 2000 ||
      !data.action_key ||
      !data.key ||
      !data.window_id ||
      (!halted &&
        (!data.session_id || !Number.isSafeInteger(data.generation))) ||
      (telegram
        ? // Only a dialog still open can take the key the hub sends for it.
          data.question_state !== 'open' ||
          typeof receipt !== 'string' ||
          !receipt.trim()
        : (process.env.DISCORD_USER_ID &&
            process.env.DISCORD_USER_ID !== data.user_id) ||
          ![reply_id, data.user_id, data.message_id, data.thread_id].every(
            (id) => typeof id === 'string' && /^[1-9]\d+$/.test(id)
          ))
    ) {
      return refused;
    }
    const original = replyStatus(data);
    if (original) {
      return original;
    }
    const [result, source] = await Promise.all([
      delivery({ id: event_id }),
      hub('get', { id: event_id })
    ]);
    const journal = source?.event;
    const event = result.events?.find(
      (/** @type {any} */ item) => item.id === event_id
    );
    if (
      !result.ok ||
      result.version !== 1 ||
      result.mode !== 'discord_only' ||
      !sameBoundary(result, boundary) ||
      state() !== 'active' ||
      !source?.ok ||
      journal?.id !== event_id ||
      journal.reply_decision ||
      event?.reply_decision ||
      ['permission', 'trust'].includes(journal.kind) ||
      journal?.worker?.root_dir !== root_dir ||
      journal.worker.action_key !== data.action_key ||
      journal.key !== data.key ||
      (telegram
        ? journal.reply_channel !== 'telegram' ||
          journal.reply_receipt !== receipt
        : journal.discord !== 'sent' ||
          String(journal.discord_id) !== data.message_id ||
          String(journal.thread_id) !== data.thread_id ||
          journal.reply_id !== reply_id) ||
      journal.reply !== 'unknown' ||
      (journal.question_state || 'open') !== data.question_state ||
      journal.answer !== 'waiting' ||
      !['session_id', 'generation', 'window_id', 'key'].every((k) =>
        halted
          ? (journal[k] ?? null) === (data[k] ?? null) &&
            (journal[k] ?? null) === (event?.[k] ?? null)
          : journal[k] === data[k] && journal[k] === event?.[k]
      ) ||
      (journal.worker.bead_id ?? null) !== (data.bead_id ?? null) ||
      (journal.worker.failure?.failure_id ?? null) !==
        (data.failure_id ?? null) ||
      (journal.worker.failure?.operation ?? null) !==
        (data.operation ?? null) ||
      (data.failure_id &&
        (journal.worker.fact?.kind !== 'operation_question' ||
          !journal.worker.fact.call_id ||
          journal.worker.fact.call_id !== event?.call_id)) ||
      (journal.worker.attempt_id ?? journal.worker.fact?.attempt_id ?? null) !==
        (attempt_id ?? null) ||
      event?.delivery_mode !== 'discord_only' ||
      event.reply_current !== true ||
      (telegram
        ? event.reply_channel !== 'telegram' || event.reply_receipt !== receipt
        : event.reply_user_id !== data.user_id ||
          event.discord !== 'sent' ||
          event.reply_id !== reply_id ||
          String(event.discord_id) !== data.message_id ||
          String(event.thread_id) !== data.thread_id) ||
      event.reply_text_sha256 !==
        createHash('sha256').update(data.text, 'utf8').digest('hex') ||
      event.action_key !== data.action_key ||
      event.bead_id !== (data.bead_id ?? null) ||
      event.attempt_id !== (attempt_id ?? null) ||
      event.question_state !== data.question_state ||
      event.answer !== 'waiting' ||
      event.reply !== 'unknown'
    ) {
      return refused;
    }
    if (halted && halts) {
      const file = replyFile(data);
      privateDirectory(path.dirname(file));
      return {
        ...name,
        ...(await halts.take(file, {
          event_id,
          reply_id,
          binding: replyIdentity(data),
          key: data.key,
          action: data.action
        }))
      };
    }
    if (!respond) {
      return refused;
    }
    const attempt =
      typeof attempt_id === 'string'
        ? store.snapshot(root_dir).attempts[attempt_id]
        : null;
    if (!attempt?.continuity) {
      if (
        telegram ||
        journal.source?.continuity ||
        (attempt_id && (!attempt || attempt.withdrawn))
      ) {
        return refused;
      }
      return answerExisting(data, event);
    }
    if (
      !journal.source?.continuity ||
      data.failure_id ||
      !['running', 'paused'].includes(attempt.status || '') ||
      attempt.hub_phase !== 'live' ||
      attempt.hub_close_intent ||
      attempt.control ||
      attempt.session_id !== data.session_id ||
      (data.question_state === 'closed_unanswered' &&
        (attempt.runner !== 'codex' || journal.kind !== 'question'))
    ) {
      return refused;
    }
    try {
      await windows.refreshDialog(attempt_id);
    } catch {
      return refused;
    }
    if (data.question_state === 'closed_unanswered') {
      // The original question may have expired since the last observation.
      // Let the hub recover its call and choices before binding this receipt.
      await respond(attempt_id, { bind_question: true });
    }
    const row = readHubRecord(
      hubAttemptDirectory(root_dir, attempt_id),
      'control.json',
      attempt_id
    );
    if (
      windows.blocked(data, data) ||
      windows.answerHeld(data) ||
      !row?.active ||
      row.close_reason ||
      row.cancelled ||
      // The hub itself answers a Telegram question of a window not paused.
      (telegram && !['paused', 'pausing'].includes(row.phase)) ||
      row.turn !== journal.turn ||
      row.question_state !== data.question_state ||
      !row.fingerprint ||
      (journal.worker_fingerprint &&
        row.fingerprint !== journal.worker_fingerprint) ||
      row.event_id !== event_id ||
      attempt?.withdrawn ||
      attempt?.bead_id !== data.bead_id ||
      row.bead_id !== data.bead_id ||
      row.question_id !== data.key ||
      event.key !== data.key ||
      !['session_id', 'generation', 'window_id'].every(
        (k) => row[k] === event[k] && event[k] === data[k]
      ) ||
      row.choices?.filter(
        (/** @type {string} */ choice) => choice === data.text
      ).length !== 1 ||
      row.answered ||
      row.decision ||
      row.queued_decision
    ) {
      return refused;
    }
    const file = replyFile(data);
    privateDirectory(path.dirname(file));
    const binding = replyIdentity(data);
    if (!savePrivate(file, { ...name, attempt_id, binding }, true)) {
      return replyStatus(data);
    }
    const response = await respond(attempt_id, {
      decision: {
        question_id: data.key,
        question_state: data.question_state,
        event_id,
        ...(telegram
          ? { channel: data.channel, receipt }
          : {
              reply_id,
              user_id: data.user_id,
              message_id: data.message_id,
              thread_id: data.thread_id
            }),
        turn: row.turn,
        window_id: row.window_id,
        round: row.round,
        generation: row.generation,
        choice: data.text,
        fingerprint: row.fingerprint,
        evidence_ref: replyEvidence(data)
      }
    });
    const confirmed = replyStatus(data);
    if (response.ok || response.reason !== 'question_changed') {
      return confirmed;
    }
    savePrivate(file, { ...refused, binding });
    return refused;
  }
  return {
    hub,
    windows,
    async features() {
      const response = await hub('capabilities', {});
      if (response?.ok !== true || response.protocol !== 1) {
        return {};
      }
      const dialog = response.worker_dialog_decision;
      const supported = Object.fromEntries(
        ['claude', 'codex', 'agy']
          .map((agent) => {
            const kinds = dialog?.version === 1 && dialog.agents?.[agent];
            return [
              agent,
              ['permission', 'plan', 'trust'].filter(
                (kind) => Array.isArray(kinds) && kinds.includes(kind)
              )
            ];
          })
          .filter(([, kinds]) => kinds.length)
      );
      const extensions = Object.keys(supported).length
        ? { worker_dialog_decision: { version: 1, agents: supported } }
        : {};
      const feature = response?.worker_thread_text;
      if (
        feature?.version !== 1 ||
        !Array.isArray(feature.agents) ||
        !Array.isArray(feature.kinds)
      ) {
        return extensions;
      }
      const agents = ['claude', 'codex', 'agy'].filter((agent) =>
        feature.agents.includes(agent)
      );
      const kinds = ['instruction', 'answer', 'late_answer'].filter((kind) =>
        feature.kinds.includes(kind)
      );
      return agents.length && kinds.length
        ? { ...extensions, worker_thread_text: { version: 1, agents, kinds } }
        : extensions;
    },
    ready,
    state,
    refresh,
    question,
    reply,
    replyStatus,
    receiptStatus,
    reservation,
    freeze: transition.freeze,
    prepare: transition.prepare,
    /**
     * What a retry from an issue thread is judged by when its turn comes.
     *
     * @param {import('./force/records.js').ForceNotice} notice
     */
    haltGuard: (notice) => halts?.guard(notice) ?? null,
    /** @param {(id:string,input:import('./worker-session.js').Intent)=>Promise<{ok:boolean,reason?:string}>} handler */
    connect(handler) {
      respond = handler;
    }
  };
}
