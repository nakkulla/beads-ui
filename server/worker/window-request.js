import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { latestImplementationAttempts } from '../../app/utils/active-attempts.js';
import {
  hubAttemptDirectory,
  hubRecordAbsent,
  hubWindowPending,
  readHubRecord
} from './hub-attempt.js';
import { workspaceSlug, workspaceStateDir } from './state-paths.js';
import {
  privateDirectory,
  privateRecord,
  savePrivate
} from './verification-queue.js';

const HEX = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_.:-]{1,256}$/;
const ACTIONS = [
  'screen',
  'focus',
  'input',
  'send',
  'answer',
  'close-pane',
  'close-tab',
  'close-workspace'
];
const TARGET = [
  'socket',
  'run_id',
  'workspace',
  'tab',
  'pane',
  'terminal',
  'start',
  'generation',
  'input_gen'
];

/**
 * Python sorts by code point, even for keys JS would enumerate as integers.
 *
 * @param {string} left
 * @param {string} right
 */
function compareKeys(left, right) {
  const a = Array.from(left);
  const b = Array.from(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return Number(a[i].codePointAt(0)) - Number(b[i].codePointAt(0));
    }
  }
  return a.length - b.length;
}

/** @param {any} value
 * @returns {string}
 */
function canonical(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort(compareKeys)
        .map((key) => JSON.stringify(key) + ':' + canonical(value[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

/** @param {any} value */
export function windowDigest(value) {
  const ascii = canonical(value).replace(
    /[\u007f-\uffff]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
  );
  return createHash('sha256').update(ascii).digest('hex');
}

/** @param {any} value */
function present(value) {
  return typeof value === 'string' && !!value.trim();
}

/** @param {any} request
 * @param {boolean} inspect
 */
function valid(request, inspect) {
  const { owner, target } = request;
  return (
    request.version === 1 &&
    [request.attempt_id, request.bead_id, request.session_id].every(
      (id) => present(id) && TOKEN.test(id) && id !== '.' && id !== '..'
    ) &&
    ACTIONS.includes(request.operation) &&
    Array.isArray(owner) &&
    owner.length === 2 &&
    owner.every((n) => Number.isSafeInteger(n) && n > 0) &&
    TARGET.every((key) => typeof target?.[key] === 'string') &&
    present(target.pane) &&
    present(target.socket) &&
    Number.isSafeInteger(target.pgid) &&
    target.pgid > 0 &&
    [request.control, request.binding].every(
      (v) => present(v) && HEX.test(v)
    ) &&
    (inspect
      ? !Object.hasOwn(request, 'request_id')
      : [request.request_id, request.fingerprint].every(
          (v) => present(v) && HEX.test(v)
        ) &&
        present(request.receipt) &&
        present(request.revision) &&
        Number.isFinite(request.expires) &&
        ['user', 'notice', 'scheduled'].includes(request.source) &&
        typeof request.inactive === 'boolean')
  );
}

/** @param {any} request
 * @param {any} result
 */
function validResult(request, result) {
  return (
    present(result?.status) &&
    (result.closed_by === undefined ||
      (result.closed_by === 'user' &&
        !request.inactive &&
        request.operation.startsWith('close-') &&
        result.status === 'done'))
  );
}

/** @param {any} row
 * @param {any} attempt
 */
function revisionOf(row, attempt) {
  const fields = [
    'attempt_id',
    'session_id',
    'window_id',
    'owner',
    'terminal',
    'generation',
    'phase',
    'round',
    'turn',
    'position',
    'question_id',
    'question_state',
    'fingerprint',
    'event_id',
    'answered',
    'paused',
    'wait',
    'stop_id',
    'close_reason',
    'disposition',
    'request',
    'decision',
    'queued_decision',
    'pending_resume',
    'cancelled',
    'authorized'
  ].map((key) => row[key] ?? null);
  return windowDigest([attempt.status, attempt.hub_phase ?? null, ...fields]);
}

/**
 * A replacement of the current attempt would run beside this window. A past
 * attempt has been replaced already, so its window holds only itself and its
 * conversation.
 *
 * @param {any} record
 * @param {any} subject
 */
function matches(record, subject) {
  // Neither side always has a session, and two missing ones are no match.
  return ['attempt_id', 'session_id', ...(record.inactive ? [] : ['bead_id'])]
    .filter((key) => present(record[key]))
    .some((key) => record[key] === subject[key]);
}

/** @param {any} request
 * @param {any} answer
 */
function permitsAnswer(request, answer) {
  return (
    request.operation === 'answer' &&
    answer?.channel === 'telegram' &&
    request.receipt === answer.receipt
  );
}

/**
 * Only the registered workspace's scheduler writes here. Each synchronous
 * transition re-reads the claim after any remote call. Only unacknowledged
 * records stay in the top directory, including those of archived attempts.
 *
 * @param {{root_dir:string,store:ReturnType<typeof import('./queue-store.js').createQueueStore>,hub:import('./worker-session.js').WorkerHub}} deps
 */
export function createWindowRequests({ root_dir, store, hub }) {
  const workspace_id = workspaceSlug(root_dir);
  const directory = path.join(workspaceStateDir(root_dir), 'window-requests');
  /** @type {Map<string,Promise<any>>} */
  const draining = new Map();
  /** @type {Map<string,Promise<void>>} */
  const recovering = new Map();
  /** @type {(attempt:any)=>boolean} */
  let operating = () => false;
  /** @type {()=>void} */
  let wake = () => {};
  /** @type {Map<string,Promise<any>>} */
  let pending = new Map();
  /** @type {((id:string,owns:()=>boolean)=>Promise<string|null>)|undefined} */
  let reconcile;
  /** @param {string} id */
  const fileOf = (id) => path.join(directory, windowDigest(id) + '.json');
  /** @param {any} request */
  const archiveOf = (request) =>
    path.join(
      directory,
      'finished',
      windowDigest(request.attempt_id),
      request.request_id + '.json'
    );
  /** @param {string} id */
  const controlOf = (id) =>
    readHubRecord(hubAttemptDirectory(root_dir, id), 'control.json', id);

  /** @param {string} file */
  function recordAt(file) {
    const record = privateRecord(file);
    if (!record) {
      return null;
    }
    const { request, result, reservation, held_control } = record;
    if (
      !request ||
      !valid(request, false) ||
      request.workspace_id !== workspace_id ||
      (file !== fileOf(request.attempt_id) && file !== archiveOf(request)) ||
      (!present(reservation) && !(result && reservation === null)) ||
      (held_control !== null &&
        (!present(held_control) || !HEX.test(held_control))) ||
      (result !== null && !validResult(request, result))
    ) {
      throw new Error('invalid window reservation');
    }
    return record;
  }

  function files() {
    try {
      const names = fs.readdirSync(directory);
      const stat = fs.lstatSync(directory);
      if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o7777) !== 0o700
      ) {
        throw new Error('unsafe window reservations');
      }
      return names
        .filter((name) => name.endsWith('.json'))
        .map((name) => path.join(directory, name));
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  /** @param {any} subject
   * @param {any} [answer]
   */
  function blocked(subject, answer) {
    if (!subject) {
      return false;
    }
    try {
      for (const file of files()) {
        let record;
        try {
          record = recordAt(file);
        } catch {
          // A damaged claim still identifies its attempt by filename.
          if (
            (subject.attempt_id && file === fileOf(subject.attempt_id)) ||
            Object.values(store.snapshot(root_dir).attempts).some(
              (a) => file === fileOf(a.attempt_id) && matches(a, subject)
            )
          ) {
            return true;
          }
          continue;
        }
        if (!record || record.result || !matches(record.request, subject)) {
          continue;
        }
        if (
          record.held_control &&
          record.request.attempt_id === subject.attempt_id &&
          permitsAnswer(record.request, answer)
        ) {
          continue;
        }
        return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Whether another reservation stands on this very window. Closing a group
   * reserves windows of the same issue one after another.
   *
   * @param {any} request
   */
  function taken({ attempt_id, session_id }) {
    return blocked({ attempt_id, session_id });
  }

  /** @param {any} request */
  function lookup(request) {
    const current = recordAt(fileOf(request.attempt_id));
    if (current?.request.request_id === request.request_id) {
      return current;
    }
    return recordAt(archiveOf(request));
  }

  /** @param {any} request */
  function inspect(request) {
    const { attempt_id: id, bead_id, session_id, target } = request;
    const queue = store.snapshot(root_dir);
    const live = queue.attempts[id];
    const attempt = live || store.readAttempt(root_dir, bead_id, id);
    const row = controlOf(id);
    if (
      !attempt ||
      attempt.attempt_id !== id ||
      attempt.bead_id !== bead_id ||
      attempt.session_id !== session_id ||
      !row ||
      row.version !== 1 ||
      row.root_dir !== root_dir ||
      row.bead_id !== bead_id ||
      row.session_id !== session_id ||
      (attempt.interactive?.pane_id &&
        attempt.interactive.pane_id !== target.pane) ||
      typeof row.active !== 'boolean' ||
      row.socket !== target.socket ||
      row.pane !== target.pane
    ) {
      return { state: 'refused' };
    }
    const latest = latestImplementationAttempts(queue.attempts);
    if (
      Object.values(queue.attempts).some(
        (other) =>
          other.attempt_id !== id &&
          (other.session_id === session_id ||
            other.interactive?.pane_id === target.pane) &&
          (other.status === 'running' ||
            hubWindowPending(other) ||
            (latest.get(other.bead_id) === other &&
              other.continuity &&
              controlOf(other.attempt_id)?.active))
      )
    ) {
      return { state: 'conflict' };
    }
    const active = !!live && latest.get(bead_id) === live && row.active;
    const dir = hubAttemptDirectory(root_dir, id);
    const hard =
      operating(attempt) ||
      (attempt.hub_phase !== 'closed' &&
        (!hubRecordAbsent(dir, 'stop.json') ||
          !hubRecordAbsent(dir, 'release.json')));
    const closing = request.operation.startsWith('close-');
    const acting =
      hard ||
      pending.has(id) ||
      !!row.request ||
      (!closing && row.phase === 'resuming');
    const busy =
      acting ||
      (closing &&
        (!row.commands_stopped ||
          !row.children_stopped ||
          !row.edits_stopped ||
          ['work', 'resuming', 'pausing', 'closing'].includes(row.phase)));
    if (!active && acting) {
      return { state: 'busy' };
    }
    return {
      state: active ? 'active' : 'inactive',
      row,
      hard,
      acting,
      busy: !!active && busy,
      revision: revisionOf(row, attempt),
      control: windowDigest(row)
    };
  }

  /** @param {any} request
   * @param {boolean} [ack]
   * @param {any} [result]
   */
  async function readHub(request, ack = false, result = null) {
    const response = await hub('status', {
      root_dir,
      attempt_id: request.attempt_id,
      window_request: request.request_id,
      ...(ack
        ? { binding: request.binding, window_ack: windowDigest(result) }
        : {})
    });
    if (!response?.ok || response.version !== 1) {
      throw new Error('window request unavailable');
    }
    const state = response.window_request;
    return state && isDeepStrictEqual(state.request, request) ? state : null;
  }

  /** @param {any} record */
  function reserved(record) {
    return {
      state: 'reserved',
      reservation: record.reservation,
      ...(record.held_control !== record.request.control
        ? { held_control: record.held_control }
        : {})
    };
  }

  /** @param {any} request
   * @param {boolean} status
   * @returns {any}
   */
  function known(request, status) {
    const record = lookup(request);
    if (!record) {
      return null;
    }
    if (!isDeepStrictEqual(record.request, request)) {
      return { state: 'refused' };
    }
    if (record.result) {
      return { state: status ? 'finished' : 'refused' };
    }
    if (!record.held_control) {
      if (status) {
        return { state: 'reserved', reservation: record.reservation };
      }
      if (draining.has(record.reservation)) {
        return draining.get(record.reservation);
      }
      // A lost response is not proof that the Worker has stopped.
      throw new Error('window reservation pending');
    }
    const answer = reserved(record);
    if (status) {
      const now = inspect(request);
      if (
        now.row &&
        !now.acting &&
        now.control === record.held_control &&
        now.state === (request.inactive ? 'inactive' : 'active')
      ) {
        return { ...answer, quiescent: true };
      }
    }
    return answer;
  }

  /** @param {any} request
   * @param {any} now
   */
  function refusal(request, now) {
    if (now.state !== (request.inactive ? 'inactive' : 'active')) {
      return now.state === 'conflict' || now.state === 'busy'
        ? now.state
        : 'refused';
    }
    if (now.hard || (!request.operation.startsWith('close-') && now.acting)) {
      return 'busy';
    }
    if (
      request.expires <= Date.now() / 1000 ||
      request.revision !== now.revision ||
      (request.control !== now.control &&
        (!request.operation.startsWith('close-') || request.inactive))
    ) {
      return 'refused';
    }
    return null;
  }

  /** @param {any} record */
  async function drain(record) {
    const { request, reservation } = record;
    const id = request.attempt_id;
    const file = fileOf(id);
    const owns = () => {
      const current = recordAt(file);
      return current?.reservation === reservation && !current.result;
    };
    const unchanged = () => {
      if (!owns()) {
        return false;
      }
      const current = inspect(request);
      return (
        current.revision === request.revision &&
        current.state === (request.inactive ? 'inactive' : 'active')
      );
    };
    const consumed =
      request.operation.startsWith('close-') && reconcile
        ? await reconcile(id, unchanged)
        : null;
    if (!owns()) {
      return { state: 'refused' };
    }
    const now = inspect(request);
    // Only the receipt just consumed can advance the inspected revision.
    const checked =
      consumed && now.control === consumed
        ? { ...now, revision: request.revision }
        : now;
    if (now.acting || refusal(request, checked)) {
      fs.unlinkSync(file);
      return { state: 'busy' };
    }
    record.held_control = now.control;
    savePrivate(file, record);
    return reserved(record);
  }

  /** @param {any} request */
  async function reserve(request) {
    const prior = known(request, false);
    if (prior) {
      return prior;
    }
    if (taken(request)) {
      return { state: 'busy' };
    }
    const reason = refusal(request, inspect(request));
    if (reason) {
      return { state: reason };
    }
    const state = await readHub(request);
    const duplicate = known(request, false);
    if (duplicate) {
      return duplicate;
    }
    if (state?.stage !== 'reserving') {
      return { state: 'refused' };
    }
    const changed = refusal(request, inspect(request));
    if (changed || taken(request)) {
      return { state: changed || 'busy' };
    }
    const file = fileOf(request.attempt_id);
    const previous = recordAt(file);
    if (previous?.result) {
      // The hub never starts another request until the last one is finished.
      archive(previous);
    }
    const record = {
      request,
      reservation: randomUUID(),
      held_control: null,
      result: null
    };
    if (!savePrivate(file, record, true)) {
      return { state: 'busy' };
    }
    const work = drain(record).finally(() =>
      draining.delete(record.reservation)
    );
    draining.set(record.reservation, work);
    return work;
  }

  /** @param {any} record */
  function archive(record) {
    const file = archiveOf(record.request);
    privateDirectory(path.dirname(file));
    fs.renameSync(fileOf(record.request.attempt_id), file);
  }

  /** @param {any} request
   * @param {any} result
   * @param {any} token
   */
  function settle(request, result, token) {
    const original = lookup(request);
    if (
      (original && !isDeepStrictEqual(original.request, request)) ||
      (token !== null &&
        (!present(token) || token !== original?.reservation)) ||
      !validResult(request, result)
    ) {
      return { state: 'refused' };
    }
    if (original?.result) {
      return {
        state: isDeepStrictEqual(original.result, result)
          ? 'finished'
          : 'refused'
      };
    }
    const file = fileOf(request.attempt_id);
    if (!original) {
      if (result.status !== 'refused') {
        return { state: 'refused' };
      }
      const old = recordAt(file);
      if (old && !old.result) {
        return { state: 'refused' };
      }
      if (old) {
        archive(old);
      }
    }
    savePrivate(file, {
      ...original,
      request,
      result,
      reservation: original?.reservation ?? null,
      held_control: original?.held_control ?? null
    });
    if (original && !request.inactive) {
      wake();
    }
    return { state: 'finished' };
  }

  /** @param {any} request
   * @param {any} result
   * @param {any} reservation
   */
  async function finish(request, result, reservation) {
    const original = lookup(request);
    if (!original?.result) {
      const state = await readHub(request);
      if (
        state?.stage !== 'finishing' ||
        !isDeepStrictEqual(state.result, result)
      ) {
        return { state: 'refused' };
      }
    }
    return settle(request, result, reservation);
  }

  /** @param {string} file */
  async function recoverOne(file) {
    const record = recordAt(file);
    if (!record) {
      return;
    }
    const { request } = record;
    let state = await readHub(request, !!record.result, record.result);
    if (
      !state ||
      !['finishing', 'finished'].includes(state.stage) ||
      !isDeepStrictEqual(recordAt(file)?.request, request)
    ) {
      return;
    }
    const { result, reservation } = state;
    if (settle(request, result, reservation).state !== 'finished') {
      return;
    }
    if (state.stage === 'finishing' && !record.result) {
      state = await readHub(request, true, result);
    }
    if (
      state?.stage === 'finished' &&
      isDeepStrictEqual(state.result, result) &&
      isDeepStrictEqual(recordAt(file)?.request, request)
    ) {
      archive(record);
    }
  }

  /**
   * The hub can keep a request whose reserve and release both missed this
   * server. It names that request when it turns a Worker operation away, and
   * nothing else here knows of it.
   *
   * @param {string} id
   * @param {any} request_id
   * @returns {Promise<boolean>} Whether that request no longer holds the window.
   */
  async function adopt(id, request_id) {
    if (typeof request_id !== 'string' || !HEX.test(request_id)) {
      return false;
    }
    const response = await hub('status', {
      root_dir,
      attempt_id: id,
      window_request: request_id
    });
    const state = response?.ok ? response.window_request : null;
    const request = state?.request;
    // The hub may finish its own release while answering this lookup.
    if (
      !['finishing', 'finished'].includes(state?.stage) ||
      !request ||
      !valid(request, false) ||
      request.attempt_id !== id ||
      request.request_id !== request_id ||
      request.workspace_id !== workspace_id
    ) {
      return false;
    }
    const prior = lookup(request);
    if (
      prior
        ? !prior.result
        : settle(request, state.result, null).state !== 'finished'
    ) {
      return false;
    }
    await recoverOne(fileOf(id)).catch(() => {});
    // The next pass acknowledges a first release again. Past that, a hub that
    // cannot reach this server must not draw one operation per pass.
    return !prior || recordAt(fileOf(id)) === null;
  }

  /** @param {any} [subject] */
  async function recover(subject) {
    await Promise.allSettled(
      files().map(async (file) => {
        const record = recordAt(file);
        if (!record || (subject && !matches(record.request, subject))) {
          return;
        }
        let work = recovering.get(file);
        if (!work) {
          work = recoverOne(file).finally(() => recovering.delete(file));
          recovering.set(file, work);
        }
        await work;
      })
    );
  }

  /** @param {string} id */
  function closedByUser(id) {
    const current = recordAt(fileOf(id));
    const row = controlOf(id);
    /** @param {any} record */
    const proved = (record) =>
      record?.result?.closed_by === 'user' &&
      record.request.session_id === row?.session_id &&
      record.request.bead_id === row?.bead_id &&
      record.request.target.socket === row?.socket &&
      record.request.target.pane === row?.pane;
    if (proved(current)) {
      return true;
    }
    const folder = path.join(directory, 'finished', windowDigest(id));
    if (!fs.existsSync(folder)) {
      return false;
    }
    return fs
      .readdirSync(folder)
      .some((name) => proved(recordAt(path.join(folder, name))));
  }

  return {
    blocked,
    adopt,
    recover,
    closedByUser,
    /** @param {Map<string,Promise<any>>} operations
     * @param {(id:string,owns:()=>boolean)=>Promise<string|null>} drainRequests
     */
    connectSession(operations, drainRequests) {
      pending = operations;
      reconcile = drainRequests;
    },
    /** @param {(attempt:any)=>boolean} busy
     * @param {()=>void} settled
     */
    connectScheduler(busy, settled) {
      operating = busy;
      wake = settled;
    },
    /** @param {'inspect'|'reserve'|'status'|'finish'} action
     * @param {any} data
     * @returns {Promise<any>}
     */
    async handle(action, data) {
      const { root_dir: root, ...body } = data;
      const { attempt_id, binding, request_id } = body;
      const echo = {
        version: 1,
        attempt_id,
        binding,
        ...(Object.hasOwn(body, 'request_id') ? { request_id } : {})
      };
      const inspect_only = action === 'inspect';
      const { result, reservation, ...original } = body;
      const request = action === 'finish' ? original : body;
      if (
        root !== root_dir ||
        !valid(request, inspect_only) ||
        (request.workspace_id !== workspace_id &&
          !(inspect_only && request.workspace_id === ''))
      ) {
        return { ...echo, state: 'refused' };
      }
      if (inspect_only) {
        const now = inspect(request);
        if (!now.row) {
          return { ...echo, state: now.state };
        }
        if (now.control !== request.control) {
          return { ...echo, state: 'refused' };
        }
        const held = taken(request);
        if (held && now.state === 'inactive') {
          return { ...echo, state: 'busy' };
        }
        return {
          ...echo,
          state: now.state,
          revision: now.revision,
          busy: held || now.busy,
          workspace_id
        };
      }
      const response =
        action === 'status'
          ? known(request, true) || { state: 'refused' }
          : action === 'reserve'
            ? await reserve(request)
            : await finish(request, result, reservation);
      return { ...echo, ...response };
    }
  };
}
