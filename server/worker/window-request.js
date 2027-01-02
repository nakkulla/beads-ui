import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { latestImplementationAttempts } from '../../app/utils/active-attempts.js';
import {
  hubAttemptDirectory,
  hubRecordAbsent,
  hubWindowPending,
  matchesHubBootstrap,
  readHubRecord
} from './hub-attempt.js';
import { activeDirectWait } from './queue-actions.js';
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

const CONNECTION = [
  'attempt_id',
  'session_id',
  'window_id',
  'generation',
  'agent'
];
const TEXT_FIELDS = ['message_id', 'sha256', 'kind', 'seq'];
const TEXT_KINDS = ['instruction', 'answer', 'late_answer'];
const DIALOG_CHOICES = new Map([
  ['permission', ['allow_once', 'deny']],
  ['plan', ['approve', 'deny', 'revise']],
  ['trust', ['trust', 'restricted', 'exit']]
]);
/** The hub gives up on a whole reservation after ten seconds. */
const LIVE_BASELINE_MS = 3000;

/** @param {any} value */
function discordId(value) {
  return (
    typeof value === 'string' &&
    /^[1-9]\d{0,18}$/.test(value) &&
    BigInt(value) < 2n ** 63n
  );
}

/** @param {any} value
 * @param {string[]} keys
 */
function pick(value, keys) {
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

/** @param {any} request */
function signed(request) {
  const { binding, ...facts } = request;
  return binding === windowDigest(facts);
}

/** @param {any} value
 * @param {string[]} keys
 */
function exactKeys(value, keys) {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}

/** @param {any} decision */
function validDecision(decision) {
  return (
    exactKeys(decision, ['click_id', 'kind', 'fingerprint', 'choice']) &&
    discordId(decision.click_id) &&
    present(decision.fingerprint) &&
    HEX.test(decision.fingerprint) &&
    DIALOG_CHOICES.get(decision.kind)?.includes(decision.choice) === true
  );
}

/** @param {any} request */
function dialogRequest(request) {
  return (
    request.operation === 'answer' &&
    validDecision(request.decision) &&
    (request.session_id !== null || request.decision.kind === 'trust') &&
    request.inactive === false &&
    request.receipt === request.decision.click_id &&
    exactKeys(request, [
      'version',
      'source',
      'operation',
      'decision',
      'receipt',
      'binding',
      'workspace_id',
      'attempt_id',
      'bead_id',
      'session_id',
      'request_id',
      'target',
      'owner',
      'control',
      'fingerprint',
      'expires',
      'revision',
      'inactive'
    ]) &&
    exactKeys(request.target, [...TARGET, 'pgid']) &&
    signed(request)
  );
}

/** @param {any} request */
function textRequest(request) {
  const { text, operation } = request;
  const base = [
    'version',
    'workspace_id',
    'bead_id',
    'source',
    'operation',
    'text',
    'binding'
  ];
  const keys =
    operation === 'lookup'
      ? base
      : operation === 'hold'
        ? [...base, ...CONNECTION, 'revision', 'request_id']
        : [
            ...base,
            'attempt_id',
            'session_id',
            'request_id',
            'revision',
            'target',
            'control',
            'receipt',
            'owner',
            'fingerprint',
            'expires',
            'inactive'
          ];
  return (
    request.version === 1 &&
    request.source === 'discord' &&
    present(request.bead_id) &&
    TOKEN.test(request.bead_id) &&
    !['.', '..'].includes(request.bead_id) &&
    Object.keys(request).length === keys.length &&
    keys.every((k) => Object.hasOwn(request, k)) &&
    discordId(text?.message_id) &&
    typeof text.sha256 === 'string' &&
    HEX.test(text.sha256) &&
    Number.isSafeInteger(text.seq) &&
    text.seq > 0 &&
    Object.keys(text).length === TEXT_FIELDS.length &&
    (TEXT_KINDS.includes(text.kind) ||
      (operation === 'lookup' && text.kind === null)) &&
    (operation !== 'hold' ||
      (request.request_id === windowDigest(['hold', text.message_id]) &&
        [request.attempt_id, request.window_id, request.agent].every(
          (v) => present(v) && TOKEN.test(v)
        ) &&
        (request.session_id === null
          ? request.generation === null && text.kind === 'instruction'
          : present(request.session_id) &&
            /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(
              request.session_id
            ) &&
            Number.isSafeInteger(request.generation) &&
            request.generation > 0) &&
        present(request.revision))) &&
    (operation !== 'send' ||
      (request.receipt === text.message_id &&
        Object.keys(request.target || {}).length === TARGET.length + 1)) &&
    signed(request)
  );
}

/** @param {any} row */
function answerProof(row) {
  return windowDigest([
    row.question_id,
    row.question_state,
    row.event_id,
    row.turn,
    row.round,
    row.fingerprint,
    row.choices
  ]);
}

/** @param {any} request
 * @param {boolean} inspect
 */
function valid(request, inspect) {
  const { owner, target } = request;
  const dialog =
    request.source === 'discord' && !inspect && dialogRequest(request);
  return (
    (request.source === 'discord'
      ? dialog ||
        (!inspect && request.operation === 'send' && textRequest(request))
      : !Object.hasOwn(request, 'text') &&
        !Object.hasOwn(request, 'decision')) &&
    request.version === 1 &&
    [
      request.attempt_id,
      request.bead_id,
      ...(dialog && request.session_id === null ? [] : [request.session_id])
    ].every(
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
        ['user', 'notice', 'scheduled', 'discord'].includes(request.source) &&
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
    !request.decision &&
    answer?.channel === 'telegram' &&
    request.receipt === answer.receipt
  );
}

/**
 * Only the registered workspace's scheduler writes here. Each synchronous
 * transition re-reads the claim after any remote call. Only unacknowledged
 * records stay in the top directory, including those of archived attempts.
 *
 * @param {{root_dir:string,store:ReturnType<typeof import('./queue-store.js').createQueueStore>,hub:import('./worker-session.js').WorkerHub,boundary?:()=>import('./notice-owner.js').Boundary|undefined}} deps
 */
export function createWindowRequests({
  root_dir,
  store,
  hub,
  boundary = () => undefined
}) {
  const workspace_id = workspaceSlug(root_dir);
  const directory = path.join(workspaceStateDir(root_dir), 'window-requests');
  /** @type {Map<string,Promise<any>>} */
  const draining = new Map();
  /** @type {Map<string,Promise<void>>} */
  const recovering = new Map();
  /** @type {(attempt:any)=>boolean} */
  let operating = () => false;
  /** @type {(id:string,bead_id:string)=>any} */
  let baseline = () => null;
  /** @type {(bead_id:string)=>Promise<string|null>} */
  let ownerRefusal = async () => null;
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

  // Admission and an input ticket are distinct. A receipt survives the
  // attempt directory, including when the hub proves no key was written.
  const dialogs = path.join(workspaceStateDir(root_dir), 'dialog-replies');
  /** @param {string} id */
  const seatFile = (id) => path.join(dialogs, windowDigest(id) + '.json');
  /** @param {any} name */
  const clickFile = ({ event_id, click_id }) =>
    path.join(dialogs, 'receipts', windowDigest([event_id, click_id]));
  /** @param {any} subject */
  function dialogHeld(subject) {
    return (
      present(subject.attempt_id) &&
      !!privateRecord(seatFile(subject.attempt_id))
    );
  }
  /** @param {any} data */
  function savedDialog({ event_id, click_id }) {
    const named = (/** @type {any} */ row) =>
      row?.event_id === event_id && row.click_id === click_id;
    const saved = privateRecord(clickFile({ event_id, click_id }));
    if (named(saved)) {
      return saved;
    }
    // A crash can separate the exclusive claim from the receipt write.
    for (const file of fs.existsSync(dialogs) ? fs.readdirSync(dialogs) : []) {
      const seat =
        file.endsWith('.json') && privateRecord(path.join(dialogs, file));
      if (named(seat)) {
        return seat;
      }
    }
    return null;
  }
  /**
   * The hub asks only after it lost the reply to this very click. One that was
   * never admitted would stay unknown for good, so it is refused here, which
   * also turns away the same click if it still arrives.
   *
   * @param {any} data
   */
  async function dialogStatus(data) {
    const { root_dir: root, event_id, click_id, channel } = data;
    if (
      root !== root_dir ||
      channel !== 'discord' ||
      !present(event_id) ||
      !discordId(click_id) ||
      Object.keys(data).length !== 4
    ) {
      return null;
    }
    const name = { event_id, channel, click_id };
    if (!savedDialog(data)) {
      const status = await hub('delivery-status', { root_dir, id: event_id });
      const event = status?.events?.find(
        (/** @type {any} */ e) => e.id === event_id
      );
      if (!savedDialog(data)) {
        if (
          !currentBoundary(status) ||
          event?.reply_channel !== channel ||
          event.reply_receipt !== click_id ||
          event.reply_decision?.click_id !== click_id ||
          event.reply !== 'unknown'
        ) {
          return null;
        }
        savePrivate(clickFile(data), { ...name, accepted: false }, true);
      }
    }
    return { ...name, accepted: savedDialog(data)?.accepted !== false };
  }
  /** @param {any} seat */
  function releaseDialog(seat) {
    const file = seatFile(seat.attempt_id);
    if (isDeepStrictEqual(privateRecord(file), seat)) {
      savePrivate(clickFile(seat), seat, true);
      fs.unlinkSync(file);
    }
  }
  /** @param {any} status */
  function currentBoundary(status) {
    const cut = boundary();
    return (
      cut?.version === 1 &&
      cut.state === 'active' &&
      cut.workspace_id === workspace_id &&
      cut.root_dir === root_dir &&
      status?.ok === true &&
      status.version === 1 &&
      status.mode === 'discord_only' &&
      ['epoch', 'workspace_id', 'history_seq', 'hub_seq'].every(
        (k) => status[k] === /** @type {any} */ (cut)[k]
      )
    );
  }
  /** @param {any} seat
   * @param {any} status */
  function reconcileDialog(seat, status) {
    if (!seat || !currentBoundary(status)) {
      return;
    }
    const event = status.events?.find(
      (/** @type {any} */ e) => e.id === seat.event_id
    );
    if (
      event?.attempt_id !== seat.attempt_id ||
      event.window_id !== seat.window_id ||
      !present(event.reply_receipt)
    ) {
      return;
    }
    // The hub can replace a receipt only after refusing the previous reply.
    if (
      event.reply_receipt !== seat.click_id ||
      (event.reply_channel === 'discord' &&
        isDeepStrictEqual(event.reply_decision, seat.decision) &&
        (event.reply === 'refused' ||
          (event.reply === 'accepted' &&
            event.reply_effect === seat.decision.choice)))
    ) {
      releaseDialog(seat);
    }
  }
  /** @param {string} attempt_id */
  async function refreshDialog(attempt_id) {
    const seat = privateRecord(seatFile(attempt_id));
    if (seat) {
      const status = await hub('delivery-status', {
        root_dir,
        id: seat.event_id
      });
      reconcileDialog(seat, status);
    }
  }
  /** @param {any} query
   * @param {any} journal
   * @param {boolean} [own] */
  function currentDialog(query, journal, own = false) {
    const now = currentText({ ...query, operation: 'dialog' }, own);
    const { row, attempt, link } = now;
    const { kind, event_id } = query;
    if (
      !row ||
      !row.active ||
      !isDeepStrictEqual(link, pick(query, CONNECTION)) ||
      !['running', 'paused'].includes(attempt.status) ||
      (attempt.continuity && attempt.hub_phase !== 'live') ||
      row.pane !== attempt.interactive?.pane_id ||
      !present(row.terminal) ||
      !Array.isArray(row.owner) ||
      row.owner.length !== 2 ||
      !row.owner.every(
        (/** @type {any} */ n) => Number.isSafeInteger(n) && n > 0
      ) ||
      ![
        'conversation',
        'work',
        'waiting',
        'paused',
        'pausing',
        'starting',
        'resuming'
      ].includes(row.phase) ||
      (!attempt.continuity &&
        !['conversation', 'paused', 'pausing'].includes(row.phase)) ||
      !journal ||
      journal.id !== event_id ||
      journal.answer !== 'waiting' ||
      journal.reply_thread_text ||
      (journal.question_state ?? 'open') !== 'open' ||
      journal.delivery_mode !== 'discord_only' ||
      journal.worker?.root_dir !== root_dir ||
      journal.worker.bead_id !== query.bead_id ||
      journal.worker.attempt_id !== link.attempt_id ||
      (journal.worker.workspace_id &&
        journal.worker.workspace_id !== workspace_id) ||
      journal.worker.failure ||
      journal.worker.role === 'resolve' ||
      journal.source?.agent !== link.agent ||
      !!journal.source.continuity !== !!attempt.continuity ||
      (journal.source.terminal && journal.source.terminal !== row.terminal) ||
      (journal.source.pane_id && journal.source.pane_id !== row.pane) ||
      (journal.source.cwd &&
        realFolder(journal.source.cwd) !== realFolder(row.worktree)) ||
      !['window_id', 'session_id', 'generation'].every(
        (k) => journal[k] === link[k]
      ) ||
      (journal.kind !== kind &&
        !(
          kind === 'plan' &&
          journal.kind === 'question' &&
          link.agent !== 'claude'
        )) ||
      !present(journal.key) ||
      !present(journal.worker.action_key)
    ) {
      return null;
    }
    if (now.starting) {
      if (
        kind !== 'trust' ||
        row.question_id ||
        (journal.source.launch_owner &&
          !isDeepStrictEqual(journal.source.launch_owner, row.launch_owner)) ||
        journal.worker_startup !== row.manual_trust ||
        journal.key !== 'startup:' + row.manual_trust
      ) {
        return null;
      }
    } else if (kind === 'plan') {
      if (
        (attempt.continuity || row.question_id) &&
        (row.question_id !== journal.key ||
          row.event_id !== event_id ||
          !present(row.fingerprint) ||
          row.fingerprint !== journal.worker_fingerprint ||
          row.turn !== journal.turn ||
          row.question_state !== 'open')
      ) {
        return null;
      }
    } else if (
      row.question_id ||
      journal.worker_startup ||
      (journal.turn && row.turn && journal.turn !== row.turn) ||
      (kind === 'trust' &&
        journal.key !== link.session_id + ':trust' &&
        !journal.key.startsWith('screen:')) ||
      (kind === 'permission' &&
        attempt.continuity &&
        (row.permission?.event_id !== event_id ||
          row.permission.key !== journal.key ||
          (journal.worker_fingerprint &&
            row.permission.fingerprint !== journal.worker_fingerprint)))
    ) {
      return null;
    }
    if (attempt.status === 'paused' || row.paused) {
      now.wait = 'paused';
    }
    now.busy = !!(
      now.busy ||
      closing(now) ||
      row.decision ||
      row.queued_decision ||
      row.answered ||
      row.pending_resume ||
      (row.phase === 'work' &&
        (row.authorized !== true || row.owner_verified !== true || !row.slot))
    );
    return now;
  }
  /** @param {any} query */
  async function inspectDialog(query) {
    const refused = { state: 'refused' };
    if (
      query.version !== 1 ||
      query.source !== 'discord' ||
      !DIALOG_CHOICES.has(query.kind) ||
      !exactKeys(query, [
        'version',
        'source',
        'workspace_id',
        'bead_id',
        'event_id',
        'operation',
        'kind',
        'binding',
        ...CONNECTION
      ]) ||
      ![query.event_id, query.bead_id, query.attempt_id].every(
        (v) => present(v) && TOKEN.test(v) && !['.', '..'].includes(v)
      ) ||
      !signed(query) ||
      (await ownerRefusal(query.bead_id))
    ) {
      return refused;
    }
    const seat = privateRecord(seatFile(query.attempt_id));
    const [source, status] = await Promise.all([
      hub('get', { id: query.event_id }),
      seat ? hub('delivery-status', { root_dir, id: seat.event_id }) : null
    ]);
    reconcileDialog(seat, status);
    const now = source?.ok && currentDialog(query, source.event);
    if (!now) {
      return refused;
    }
    return {
      state: 'active',
      workspace_id,
      bead_id: query.bead_id,
      event_id: query.event_id,
      ...now.link,
      phase: now.phase,
      revision: now.revision,
      wait: now.wait,
      busy: now.busy || answerHeld(query)
    };
  }
  /** @param {any} data
   * @param {any} proof */
  function choicesMatch(data, proof) {
    const { decision, reason } = data;
    const choices = proof.choices;
    const allowed = DIALOG_CHOICES.get(decision.kind);
    if (
      !allowed ||
      !Array.isArray(choices) ||
      !choices.length ||
      !choices.every(
        (c) =>
          allowed.includes(c?.id) &&
          c.effect === c.id &&
          present(c.label) &&
          typeof c.takes_text === 'boolean' &&
          (!c.takes_text || (data.agent === 'claude' && c.id === 'revise'))
      ) ||
      new Set(choices.map((c) => c.id)).size !== choices.length
    ) {
      return false;
    }
    const choice = choices.find((c) => c.id === decision.choice);
    if (!choice) {
      return false;
    }
    return choice.takes_text
      ? present(reason) &&
          Buffer.byteLength(reason) <= 1010 &&
          !/[\p{C}\p{Zl}\p{Zp}]/u.test(reason) &&
          proof.reason_sha256 ===
            createHash('sha256').update(reason).digest('hex')
      : !Object.hasOwn(data, 'reason') &&
          !Object.hasOwn(proof, 'reason_sha256');
  }
  /** @param {any} data */
  async function dialogEvidence(data) {
    const id = data.event_id;
    const [source, status] = await Promise.all([
      hub('get', { id }),
      hub('delivery-status', { root_dir, id })
    ]);
    const event = status?.events?.find((/** @type {any} */ e) => e.id === id);
    const journal = source?.event;
    if (!source?.ok || !currentBoundary(status) || !event || !journal) {
      return null;
    }
    return { status, event, journal };
  }
  /** @param {any} data
   * @param {any} evidence
   * @param {any} [request] */
  function confirmedDialog(data, evidence, request) {
    if (!evidence) {
      return false;
    }
    const { status, event, journal } = evidence;
    const { decision, agent } = data;
    const proof = event.reply_proof;
    const now = currentDialog(
      { ...data, kind: decision.kind },
      journal,
      !!request
    );
    if (
      !now ||
      !currentBoundary(status) ||
      !proof ||
      !isDeepStrictEqual(proof, journal.reply_proof)
    ) {
      return false;
    }
    const { row, link } = now;
    if (
      now.wait ||
      now.busy ||
      event.reply_current !== true ||
      event.question_state !== 'open' ||
      event.thread_state !== 'linked' ||
      String(event.guild_id) !== proof.guild_id ||
      event.bead_id !== data.bead_id ||
      event.attempt_id !== link.attempt_id ||
      event.action_key !== journal.worker.action_key ||
      event.kind !== journal.kind ||
      ![event, journal].every(
        (e) =>
          e.delivery_mode === 'discord_only' &&
          e.reply === 'unknown' &&
          e.answer === 'waiting' &&
          e.reply_channel === 'discord' &&
          e.reply_id === decision.click_id &&
          e.reply_receipt === decision.click_id &&
          discordId(e.reply_user_id) &&
          e.reply_user_id === event.reply_user_id &&
          e.discord === 'sent' &&
          e.key === journal.key &&
          String(e.discord_id) === proof.message_id &&
          String(e.thread_id) === proof.thread_id &&
          isDeepStrictEqual(e.reply_decision, decision) &&
          ['session_id', 'generation', 'window_id'].every(
            (k) => e[k] === link[k]
          )
      ) ||
      (process.env.DISCORD_USER_ID &&
        event.reply_user_id !== process.env.DISCORD_USER_ID) ||
      proof.phase !== row.phase ||
      proof.revision !== now.revision ||
      proof.epoch !== status.epoch ||
      proof.agent !== agent ||
      proof.control !== windowDigest(row) ||
      proof.round !== (row.round ?? null) ||
      (now.starting
        ? proof.turn !== null
        : !present(proof.turn) ||
          (journal.turn && journal.turn !== proof.turn) ||
          (now.attempt.continuity && row.turn !== proof.turn)) ||
      !present(proof.target) ||
      !HEX.test(proof.target) ||
      !present(proof.input_gen) ||
      !/^\d+$/.test(proof.input_gen) ||
      proof.window_request !== undefined ||
      (now.starting
        ? proof.file !== null ||
          proof.cursor !== null ||
          event.worker_startup !== row.manual_trust
        : !Number.isSafeInteger(proof.cursor) ||
          proof.cursor < 0 ||
          !Array.isArray(proof.file) ||
          proof.file.length !== 2 ||
          !proof.file.every(Number.isSafeInteger))
    ) {
      return false;
    }
    if (request) {
      return (
        data.proof === windowDigest(proof) &&
        request.revision === proof.revision &&
        request.control === proof.control &&
        request.target.input_gen === proof.input_gen &&
        request.target.pane === row.pane &&
        request.target.socket === row.socket &&
        request.target.terminal === row.terminal &&
        isDeepStrictEqual(request.owner, row.owner) &&
        (!now.starting ||
          (request.target.pgid === row.owner[0] &&
            request.target.start === String(row.owner[1]) &&
            proof.target ===
              windowDigest({
                ...request.target,
                owner: row.owner,
                folder: realFolder(row.worktree),
                launch_owner: row.launch_owner
              })))
      );
    }
    return (
      event.action_key === data.action_key &&
      event.key === data.key &&
      event.reply_user_id === data.user_id &&
      ['guild_id', 'thread_id', 'message_id'].every(
        (k) => proof[k] === data[k]
      ) &&
      choicesMatch(data, proof)
    );
  }

  /** @param {any} data */
  async function admitDialog(data) {
    const { event_id, channel, decision, attempt_id } = data;
    const name = { event_id, channel, click_id: decision?.click_id };
    const refused = { ...name, accepted: false };
    if (
      channel !== 'discord' ||
      data.root_dir !== root_dir ||
      data.workspace_id !== workspace_id ||
      !validDecision(decision) ||
      ![event_id, attempt_id, data.bead_id].every(
        (v) => present(v) && TOKEN.test(v)
      ) ||
      ![data.user_id, data.guild_id, data.thread_id, data.message_id].every(
        discordId
      ) ||
      !exactKeys(data, [
        'root_dir',
        'channel',
        'event_id',
        'guild_id',
        'thread_id',
        'message_id',
        'user_id',
        'workspace_id',
        'bead_id',
        'decision',
        'key',
        'action_key',
        ...CONNECTION,
        ...(Object.hasOwn(data, 'reason') ? ['reason'] : [])
      ])
    ) {
      return refused;
    }
    const digest = windowDigest(data);
    const file = seatFile(attempt_id);
    const prior = () => privateRecord(clickFile(name)) || privateRecord(file);
    const known = prior();
    if (known?.event_id === event_id && known.click_id === decision.click_id) {
      return { ...name, accepted: known.digest === digest };
    }
    if (await ownerRefusal(data.bead_id)) {
      return refused;
    }
    const evidence = await dialogEvidence(data);
    const previous = prior();
    if (previous) {
      return { ...name, accepted: previous.digest === digest };
    }
    if (!confirmedDialog(data, evidence) || answerHeld(data) || blocked(data)) {
      return refused;
    }
    const seat = {
      ...name,
      ...pick(data, CONNECTION),
      bead_id: data.bead_id,
      decision,
      digest,
      proof: windowDigest(evidence?.event.reply_proof)
    };
    if (!savePrivate(file, seat, true)) {
      return refused;
    }
    savePrivate(clickFile(name), seat, true);
    return { ...name, accepted: true };
  }

  // A hold outlives the short pane operation. The file name identifies the
  // affected issue even if a crash or damage makes the contents unreadable.
  const texts = path.join(workspaceStateDir(root_dir), 'thread-text');
  /** @param {string} bead_id
   * @param {string} message_id
   */
  const textFile = (bead_id, message_id) =>
    path.join(texts, windowDigest(bead_id) + '-' + message_id + '.json');
  /** @param {string} [bead_id] */
  function textFiles(bead_id) {
    if (!fs.existsSync(texts)) {
      return [];
    }
    privateDirectory(texts);
    const prefix = bead_id ? windowDigest(bead_id) + '-' : '';
    return fs
      .readdirSync(texts)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
      .map((name) => path.join(texts, name));
  }
  /** @param {any} record
   * @param {boolean} [exclusive]
   */
  function saveText(record, exclusive = false) {
    return savePrivate(
      textFile(record.hold.bead_id, record.hold.text.message_id),
      { record, digest: windowDigest(record) },
      exclusive
    );
  }
  /** @param {string} file */
  function readText(file) {
    const saved = privateRecord(file);
    if (!saved) {
      return null;
    }
    const { record, digest } = saved;
    const hold = record?.hold;
    if (
      !hold ||
      !textRequest(hold) ||
      hold.operation !== 'hold' ||
      hold.workspace_id !== workspace_id ||
      file !== textFile(hold.bead_id, hold.text.message_id) ||
      !present(record.reservation) ||
      digest !== windowDigest(record)
    ) {
      throw new Error('invalid thread reservation');
    }
    return record;
  }
  /** @param {string} bead_id */
  const records = (bead_id) => textFiles(bead_id).map(readText).filter(Boolean);
  /** @param {any} request */
  const recordFor = (request) =>
    readText(textFile(request.bead_id, request.text.message_id));
  /** @param {any} record */
  const occupied = (record) =>
    !record.released && !['refused', 'superseded'].includes(record.result);

  /** @param {any} attempt */
  function limitStop(attempt) {
    if (!attempt) {
      return false;
    }
    const id = attempt.attempt_id;
    const dir = hubAttemptDirectory(root_dir, id);
    const stop = readHubRecord(dir, 'stop.json', id);
    const owner = readHubRecord(dir, 'owner.json', id);
    const row = controlOf(id);
    const last = row?.last_request;
    if (
      last?.operation === 'close' &&
      last.outcome === 'completed' &&
      !row.active &&
      ((last.reason === 'unsupported' &&
        last.recovery?.kind === 'leaf_limit_recovered') ||
        (last.reason === 'account_changed' && attempt.runner === 'claude'))
    ) {
      return true;
    }
    return (
      matchesHubBootstrap(stop, owner) &&
      (stop.evidence?.kind === 'leaf_limit_recovered' ||
        (attempt.runner === 'claude' &&
          (stop.evidence?.kind === 'claude_continuation' ||
            stop.evidence?.kind === 'provider_rejection' ||
            (stop.evidence?.kind === 'result_line' &&
              attempt.cause?.startsWith('provider_outage:')))))
    );
  }
  /** @param {any} entry */
  function movable(entry) {
    return (
      entry.hold.text.kind === 'instruction' &&
      !!entry.link.session_id &&
      !entry.input &&
      !entry.result &&
      !entry.answer &&
      !blocked(entry.link)
    );
  }
  /** @param {any} subject
   * @param {'launch'|'close'|'limit'|'restored'} [purpose]
   */
  function textHeld(subject, purpose = 'launch') {
    const bead_id = typeof subject === 'string' ? subject : subject?.bead_id;
    if (!bead_id) {
      return false;
    }
    try {
      return records(bead_id).some((entry) => {
        if (
          purpose === 'restored' &&
          entry.result === 'delivered' &&
          (entry.link.attempt_id === subject.attempt_id ||
            entry.link.session_id === subject.session_id)
        ) {
          return true;
        }
        if (!occupied(entry)) {
          return false;
        }
        if (
          purpose === 'limit' &&
          movable(entry) &&
          subject.attempt_id === entry.link.attempt_id
        ) {
          return false;
        }
        return true;
      });
    } catch {
      return true;
    }
  }
  /** @param {any} prior
   * @param {any} child
   */
  function permittedChild(prior, child) {
    return (
      prior &&
      child?.resumed_from === prior.attempt_id &&
      prior.bead_id === child.bead_id &&
      prior.hub_phase === 'closed' &&
      !prior.withdrawn &&
      child.runner === prior.runner &&
      child.repo === prior.repo &&
      !child.forked_from_session_id &&
      (['provider_outage', 'account_switch'].includes(child.auto_resume_kind) ||
        (prior.runner === 'claude' &&
          child.claude_account &&
          child.claude_account !== prior.claude_account)) &&
      limitStop(prior)
    );
  }
  const changedText = store.guardThreadText(root_dir, (bead_id, child) => {
    if (!textHeld(bead_id)) {
      return false;
    }
    const prior =
      child?.resumed_from &&
      store.snapshot(root_dir).attempts[child.resumed_from];
    return !permittedChild(prior, child) || textHeld(prior, 'limit');
  });
  /** @param {any} subject */
  function answerHeld(subject) {
    try {
      if (dialogHeld(subject)) {
        return true;
      }
      return records(subject.bead_id).some(
        (entry) =>
          entry.answer &&
          !['refused', 'superseded'].includes(entry.result) &&
          entry.link.attempt_id === subject.attempt_id &&
          (entry.answer.event_id === subject.event_id ||
            (occupied(entry) && !subject.event_id))
      );
    } catch {
      return true;
    }
  }
  /** @param {any} attempt
   * @param {any} row
   */
  function waitFor(attempt, row) {
    if (
      !row.close_reason &&
      (row.paused || ['paused', 'pausing'].includes(row.phase))
    ) {
      return 'paused';
    }
    if (
      row.state === 'limited' ||
      (row.active &&
        attempt.status !== 'done' &&
        ['limit', 'provider'].includes(row.wait)) ||
      (attempt.status === 'paused' &&
        attempt.cause?.startsWith('provider_outage:')) ||
      attempt.leaf_limit_question
    ) {
      return 'limit';
    }
    if (store.humanWaitBlocked(root_dir, attempt.bead_id)) {
      return 'hold';
    }
    // A retained wait describes the old turn. Delivery grants no authority
    // to resume it. Only a current operation needs the input to stand by.
    if (!row.active) {
      return null;
    }
    if (
      row.shared_operation ||
      attempt.quickfix_landing?.deploy_wait?.state === 'running'
    ) {
      return 'review';
    }
    if (
      attempt.status !== 'done' &&
      (row.disposition === 'hold' || row.wait === 'prerequisite')
    ) {
      return 'hold';
    }
    return null;
  }
  /** @param {any} request
   * @param {boolean} [own]
   * @returns {any}
   */
  function currentText(request, own = false) {
    const { bead_id } = request;
    const queue = store.snapshot(root_dir);
    const all = store.readAttemptsForBead(root_dir, bead_id, true);
    const attempt = latestImplementationAttempts(
      Object.fromEntries(all.map((a) => [a.attempt_id, a]))
    ).get(bead_id);
    if (!attempt) {
      return { state: 'refused' };
    }
    const { attempt_id: id, session_id } = attempt;
    const dialog = request.operation === 'dialog';
    const entry = dialog ? null : recordFor(request);
    const previous = entry?.link;
    if (previous && previous.attempt_id === id && limitStop(attempt)) {
      const children = all.filter(
        (a) => a.resumed_from === id && a.status === 'running'
      );
      if (children.length > 1) {
        return { state: 'ambiguous' };
      }
      if (
        children.length === 1 &&
        permittedChild(attempt, children[0]) &&
        movable(entry)
      ) {
        const old = controlOf(id);
        if (!old) {
          throw new Error('recovery identity unavailable');
        }
        return {
          ...previous,
          state: old.active ? 'active' : 'inactive',
          phase: old.phase,
          busy: true,
          wait: 'limit',
          revision: revisionOf(old, attempt)
        };
      }
    }
    const other = all.filter(
      (a) =>
        a.attempt_id !== id && (a.status === 'running' || hubWindowPending(a))
    );
    const sessions = Object.values(queue.interactive_sessions);
    if (
      other.length ||
      sessions.some(
        (s) =>
          s.settled_at === null &&
          s.attempt_id !== id &&
          (s.bead_id === bead_id ||
            (!!session_id && s.session_id === session_id))
      ) ||
      Object.values(queue.attempts).some(
        (a) =>
          a.bead_id !== bead_id &&
          !!session_id &&
          a.session_id === session_id &&
          (hubWindowPending(a) || a.status === 'running')
      )
    ) {
      return { state: 'ambiguous' };
    }
    if (
      attempt.withdrawn ||
      ['discarded', 'superseded'].includes(attempt.status) ||
      activeDirectWait(queue, bead_id) ||
      queue.session_handoffs[bead_id] ||
      attempt.dismissed_at != null ||
      (entry && !isDeepStrictEqual(entry.hold.text, request.text))
    ) {
      return { state: 'superseded' };
    }
    const prior =
      previous && all.find((a) => a.attempt_id === previous.attempt_id);
    const moving = previous && id !== previous.attempt_id;
    if (
      moving &&
      (!movable(entry) ||
        !permittedChild(prior, attempt) ||
        all.filter((a) => a.resumed_from === previous.attempt_id).length !== 1)
    ) {
      return { state: 'superseded' };
    }
    if (moving && (!session_id || attempt.hub_phase === 'opening')) {
      const old = controlOf(previous.attempt_id);
      if (!old) {
        throw new Error('recovery identity unavailable');
      }
      return {
        ...previous,
        state: old.active ? 'active' : 'inactive',
        phase: old.phase,
        busy: true,
        wait: 'limit',
        revision: revisionOf(old, prior)
      };
    }
    const conversation = dialog && !attempt.continuity;
    if (!conversation && (!attempt.continuity || attempt.transport !== 'hub')) {
      return { state: 'superseded' };
    }
    const row = controlOf(id);
    const starting =
      row?.phase === 'starting' &&
      row.session_id === null &&
      row.generation === null;
    if (
      previous?.session_id === null &&
      (attempt.hub_phase === 'closed' ||
        attempt.hub_phase === 'refused' ||
        attempt.hub_close_intent ||
        row?.cancelled ||
        row?.close_reason)
    ) {
      return { state: 'superseded' };
    }
    if (
      starting &&
      (!row.active ||
        conversation ||
        attempt.status !== 'running' ||
        attempt.hub_phase !== 'live' ||
        attempt.hub_close_intent ||
        attempt.control ||
        row.cancelled ||
        row.close_reason ||
        (row.startup_session_id &&
          session_id &&
          row.startup_session_id !== session_id))
    ) {
      return { state: 'superseded' };
    }
    if (
      starting &&
      (!present(row.manual_trust) || (session_id && !row.startup_session_id))
    ) {
      if (previous && previous.window_id === row.window_id) {
        throw new Error('opening transition pending');
      }
      return { state: 'refused' };
    }
    if (!starting && !present(session_id)) {
      return { state: 'superseded' };
    }
    if (conversation) {
      const live = sessions.filter(
        (s) =>
          s.state === 'live' &&
          s.settled_at === null &&
          s.attempt_id === id &&
          !s.shared_kind
      );
      if (
        live.length !== 1 ||
        live[0].session_id !== session_id ||
        live[0].bead_id !== bead_id ||
        live[0].provider !== attempt.runner ||
        live[0].pane_id !== row?.pane ||
        live[0].cwd !== row?.worktree
      ) {
        return { state: 'refused' };
      }
    }
    if (
      !row ||
      row.version !== 1 ||
      typeof row.active !== 'boolean' ||
      !present(row.phase) ||
      !present(row.window_id) ||
      (!starting &&
        (!Number.isSafeInteger(row.generation) || row.generation <= 0)) ||
      !present(row.worktree) ||
      !present(row.socket) ||
      !present(row.pane)
    ) {
      throw new Error('thread control unavailable');
    }
    if (
      row.root_dir !== root_dir ||
      row.bead_id !== bead_id ||
      (!starting && row.session_id !== session_id) ||
      row.agent !== attempt.runner ||
      !['claude', 'codex', 'agy'].includes(row.agent) ||
      row.cancelled ||
      (row.active && !queue.attempts[id])
    ) {
      return { state: 'superseded' };
    }
    const link = pick(row, CONNECTION);
    const binding = !moving && previous?.session_id === null && !starting;
    if (
      !moving &&
      previous &&
      !row.active &&
      entry.opening_generation === row.generation
    ) {
      link.generation = previous.generation;
    }
    let recovery;
    if (moving) {
      const old = controlOf(previous.attempt_id);
      if (!old || old.active || attempt.hub_phase !== 'live') {
        throw new Error('recovery pending');
      }
      if (
        session_id !== previous.session_id ||
        old.worktree !== row.worktree ||
        !isDeepStrictEqual(pick(old, CONNECTION), previous)
      ) {
        return { state: 'superseded' };
      }
      recovery = { id, from: previous, to: link };
    } else if (binding) {
      if (
        !entry.opening ||
        entry.input ||
        entry.result ||
        entry.hold.text.kind !== 'instruction' ||
        !row.active ||
        attempt.hub_phase !== 'live' ||
        previous.window_id !== link.window_id ||
        previous.agent !== link.agent ||
        entry.folder !== row.worktree ||
        !isDeepStrictEqual(entry.launch_owner, row.launch_owner) ||
        entry.opening.pane !== row.pane ||
        entry.opening.socket !== row.socket ||
        entry.opening.terminal !== row.terminal
      ) {
        return { state: 'superseded' };
      }
    } else if (previous && !isDeepStrictEqual(previous, link)) {
      return { state: 'superseded' };
    }
    const switching =
      limitStop(attempt) ||
      (row.request?.operation === 'close' &&
        (row.request?.recovery?.kind === 'leaf_limit_recovered' ||
          row.request.reason === 'account_changed'));
    const wait = switching ? 'limit' : waitFor(attempt, row);
    const busy = !!(
      switching ||
      operating(attempt) ||
      pending.has(id) ||
      row.request ||
      (!dialog && dialogHeld(link)) ||
      (row.active &&
        (row.close_reason || ['closing', 'resuming'].includes(row.phase))) ||
      (!own && taken(link)) ||
      attempt.hub_close_intent ||
      attempt.control
    );
    return {
      state: row.active ? 'active' : 'inactive',
      link,
      row,
      attempt,
      revision: revisionOf(row, attempt),
      phase: row.phase,
      wait,
      busy,
      starting,
      binding,
      recovery
    };
  }
  /** @param {any} request */
  async function lookupText(request) {
    let now = currentText(request);
    if (!now.row) {
      return now;
    }
    const reason = await ownerRefusal(request.bead_id);
    if (reason === 'session_owned') {
      return { state: 'superseded' };
    }
    if (reason) {
      throw new Error('thread owner unavailable');
    }
    const found = now.starting
      ? null
      : await hub('inspect', { session_id: now.link.session_id });
    const before = now;
    now = currentText(request);
    if (!now.row) {
      return now;
    }
    if (!isDeepStrictEqual(before.link, now.link)) {
      return { state: 'superseded' };
    }
    const { state, phase, revision, wait, busy, link, recovery } = now;
    const result = {
      state,
      phase,
      revision,
      wait,
      busy,
      ...link,
      ...(recovery ? { recovery } : {})
    };
    if (now.starting) {
      return { ...result, startup_fingerprint: now.row.manual_trust };
    }
    if (
      !found?.ok ||
      found.session_id !== link.session_id ||
      !['alive', 'dead'].includes(found.alive)
    ) {
      if (busy && wait === 'limit') {
        return result;
      }
      throw new Error('thread window unavailable');
    }
    if (found.alive === 'dead') {
      return busy && wait === 'limit' ? result : { ...result, state: 'absent' };
    }
    if (
      (found.agent && found.agent !== link.agent) ||
      (found.socket && found.socket !== now.row.socket)
    ) {
      return { state: 'superseded' };
    }
    if (found.generation != null && found.generation !== link.generation) {
      if (
        now.row.active ||
        !Number.isSafeInteger(found.generation) ||
        found.generation < 1 ||
        recordFor(request)
      ) {
        return { state: 'superseded' };
      }
      result.generation = found.generation;
    }
    return result;
  }
  /** @param {any} hold */
  async function journalText(hold) {
    const result = await hub('status', {
      root_dir,
      thread_text: hold.text.message_id
    });
    if (!result?.ok || result.version !== 1 || !result.thread_text) {
      throw new Error('thread journal unavailable');
    }
    return result.thread_text;
  }
  /** @param {any} item */
  const originOf = (item) =>
    windowDigest([
      item.epoch,
      item.issue,
      item.guild_id,
      item.thread_id,
      item.user_id,
      item.reference,
      item.event_id ?? null,
      item.answer_kind ?? null,
      item.question ?? null
    ]);
  /** @param {any} hold
   * @param {any} item
   * @param {any} [entry]
   */
  function matchesText(hold, item, entry) {
    const cut = boundary();
    return (
      cut?.version === 1 &&
      cut.state === 'active' &&
      cut.root_dir === root_dir &&
      cut.workspace_id === workspace_id &&
      cut.epoch === item.epoch &&
      item.workspace_id === workspace_id &&
      item.root_dir === root_dir &&
      item.bead_id === hold.bead_id &&
      item.issue === windowDigest([workspace_id, 'issue', hold.bead_id]) &&
      isDeepStrictEqual(hold, item.hold) &&
      isDeepStrictEqual(hold.text, pick(item, TEXT_FIELDS)) &&
      [item.guild_id, item.thread_id, item.user_id].every(discordId) &&
      (!process.env.DISCORD_USER_ID ||
        item.user_id === process.env.DISCORD_USER_ID) &&
      (item.reference?.kind === 'none'
        ? item.reference.message_id === null
        : item.reference?.kind === 'reply' &&
          discordId(item.reference.message_id)) &&
      (!entry ||
        (entry.reservation === item.reservation &&
          entry.origin === originOf(item))) &&
      (item.body === null
        ? ['delivered', 'refused'].includes(item.state)
        : present(item.body) &&
          createHash('sha256').update(item.body).digest('hex') === item.sha256)
    );
  }
  /** @param {string} folder */
  function realFolder(folder) {
    return fs.existsSync(folder)
      ? fs.realpathSync(folder)
      : path.resolve(folder);
  }
  /** @param {any} row
   * @param {any} item */
  function targetMatches(row, item) {
    const t = item.target;
    if (
      !t ||
      !present(t.folder) ||
      !path.isAbsolute(t.folder) ||
      !path.isAbsolute(row.worktree)
    ) {
      return false;
    }
    return (
      t.socket === row.socket &&
      t.socket === item.socket &&
      t.terminal === item.terminal &&
      realFolder(row.worktree) === realFolder(t.folder) &&
      (row.phase === 'starting'
        ? item.kind === 'instruction' &&
          !item.event_id &&
          !item.question &&
          t.terminal === row.terminal &&
          isDeepStrictEqual(t.launch_owner, row.launch_owner) &&
          t.pgid === row.owner?.[0] &&
          t.start === String(row.owner?.[1]) &&
          present(t.input_gen)
        : present(t.transcript) &&
          Array.isArray(t.file) &&
          t.file.length === 2 &&
          t.file.every(Number.isSafeInteger)) &&
      Array.isArray(t.owner) &&
      t.owner.length === 2 &&
      t.owner.every(
        (/** @type {any} */ n) => Number.isSafeInteger(n) && n > 0
      ) &&
      TARGET.slice(0, -1).every((k) => present(t[k])) &&
      Number.isSafeInteger(t.pgid) &&
      t.pgid > 0 &&
      (t.opening_generation === undefined ||
        t.opening_generation === row.generation) &&
      (t.terminal !== row.terminal ||
        (t.pane === row.pane && isDeepStrictEqual(t.owner, row.owner)))
    );
  }
  /** @param {string} id */
  function restoredTicket(id) {
    const dir = hubAttemptDirectory(root_dir, id);
    const ticket = privateRecord(path.join(dir, 'restored-close.json'));
    const index = privateRecord(
      path.join(
        workspaceStateDir(root_dir),
        'restored-pending',
        path.basename(dir)
      )
    );
    if (index && index.request_id !== ticket?.request_id) {
      return index;
    }
    return ticket?.state === 'pending' || index ? ticket : null;
  }
  /** @param {any} request */
  async function refusedClose(request) {
    const { attempt_id } = request;
    const ticket = restoredTicket(attempt_id);
    if (
      !ticket ||
      !present(ticket.request_id) ||
      ticket.session_id !== request.session_id ||
      ticket.window_id !== request.window_id ||
      ticket.bead_id !== request.bead_id
    ) {
      return null;
    }
    const status = await hub('worker-restored status', {
      root_dir,
      attempt_id,
      request_id: ticket.request_id
    }).catch(() => null);
    return status?.ok &&
      status.version === 1 &&
      status.attempt_id === attempt_id &&
      status.request_id === ticket.request_id &&
      status.window_id === ticket.window_id &&
      status.target === ticket.target &&
      status.outcome === 'refused' &&
      status.attempted === false &&
      status.state === 'present'
      ? ticket.request_id
      : null;
  }
  /** @param {any} now
   * @param {string|null} [cleared]
   */
  function closing(now, cleared = null) {
    const { attempt_id: id, bead_id } = now.attempt;
    const dir = hubAttemptDirectory(root_dir, id);
    const ticket = restoredTicket(id);
    return (
      (ticket && (!cleared || ticket.request_id !== cleared)) ||
      [...store.laneLaunches(root_dir).values()].some(
        (launch) => launch.bead_id === bead_id
      ) ||
      (now.attempt.hub_phase !== 'closed' &&
        !limitStop(now.attempt) &&
        (!hubRecordAbsent(dir, 'stop.json') ||
          !hubRecordAbsent(dir, 'release.json'))) ||
      now.row.request?.operation === 'close' ||
      now.attempt.hub_close_intent ||
      operating(now.attempt)
    );
  }
  /** @param {any} entry
   * @param {any} request
   * @param {boolean} status */
  function heldResponse(entry, request, status) {
    if (!entry) {
      return { state: status ? 'missing' : 'refused' };
    }
    if (!isDeepStrictEqual(entry.hold, request)) {
      return { state: 'conflict' };
    }
    return entry.result && entry.result !== 'unknown'
      ? { state: status ? 'finished' : 'refused' }
      : { state: 'reserved', reservation: entry.reservation };
  }
  /** @param {any} request */
  async function holdText(request) {
    const before = recordFor(request);
    if (before) {
      return heldResponse(before, request, false);
    }
    const reason = await ownerRefusal(request.bead_id);
    if (reason === 'session_owned') {
      return { state: 'refused' };
    }
    if (reason) {
      throw new Error('thread owner unavailable');
    }
    const cleared = await refusedClose(request);
    const starting = request.session_id === null;
    const observed = starting
      ? null
      : await hub('inspect', { session_id: request.session_id });
    const item = await journalText(request);
    const duplicate = recordFor(request);
    if (duplicate) {
      return heldResponse(duplicate, request, false);
    }
    const now = currentText(request);
    if (!starting && (!observed?.ok || observed.alive === 'unknown')) {
      throw new Error('thread window unavailable');
    }
    if (
      !starting &&
      (observed.session_id !== request.session_id ||
        observed.alive !== 'alive' ||
        (observed.generation != null &&
          observed.generation !== request.generation) ||
        (observed.agent && observed.agent !== request.agent) ||
        (observed.pane_id && observed.pane_id !== item.target?.pane) ||
        (observed.terminal && observed.terminal !== item.target?.terminal) ||
        (observed.socket && observed.socket !== item.target?.socket))
    ) {
      return { state: 'refused' };
    }
    if (
      !starting &&
      now.row &&
      !now.row.active &&
      observed.generation === request.generation
    ) {
      now.link.generation = request.generation;
    }
    if (
      !now.row ||
      !matchesText(request, item) ||
      item.state !== 'holding' ||
      item.reservation ||
      item.cursor != null ||
      item.send_id ||
      !isDeepStrictEqual(item.recoveries, []) ||
      !isDeepStrictEqual(now.link, pick(request, CONNECTION)) ||
      !isDeepStrictEqual(now.link, pick(item, CONNECTION)) ||
      request.revision !== now.revision ||
      !targetMatches(now.row, item)
    ) {
      return { state: 'refused' };
    }
    if (
      taken(now.link) ||
      closing(now, cleared) ||
      (now.row.active && now.row.close_reason)
    ) {
      return { state: 'busy' };
    }
    if (
      textFiles().some((file) =>
        file.endsWith('-' + item.message_id + '.json')
      ) ||
      records(request.bead_id).some((entry) => entry.hold.text.seq === item.seq)
    ) {
      return { state: 'conflict' };
    }
    const record = {
      hold: request,
      cleared,
      reservation: randomUUID(),
      link: now.link,
      ...(starting
        ? {
            launch_owner: item.target.launch_owner,
            opening: pick(item.target, [
              'socket',
              'run_id',
              'pane',
              'terminal',
              'tab',
              'folder'
            ])
          }
        : {}),
      target: windowDigest(item.target),
      folder: now.row.worktree,
      opening_generation: now.row.generation,
      origin: originOf(item),
      recoveries: [],
      answer: null,
      input: null,
      result: null
    };
    if (!saveText(record, true)) {
      return { state: 'conflict' };
    }
    changedText();
    return heldResponse(record, request, false);
  }
  /** @param {any} entry
   * @param {any} item
   * @param {any} now */
  function sameDestination(entry, item, now) {
    if (
      !now.row ||
      !matchesText(entry.hold, item, entry) ||
      item.state !== 'queued' ||
      item.cursor != null ||
      item.send_id ||
      !targetMatches(now.row, item) ||
      !isDeepStrictEqual(pick(item, CONNECTION), now.link)
    ) {
      return false;
    }
    const target = windowDigest(item.target);
    if (now.binding) {
      // The hub repins only after proving the opening's launch process and
      // unique session. Never transfer a question or a prior input.
      if (
        !isDeepStrictEqual(
          entry.opening,
          pick(item.target, Object.keys(entry.opening))
        ) ||
        !isDeepStrictEqual(item.recoveries, []) ||
        item.kind !== 'instruction' ||
        item.target.terminal !== now.row.terminal ||
        item.target.opening_generation !== now.row.generation
      ) {
        return false;
      }
      entry.link = now.link;
      entry.opening_generation = now.row.generation;
      entry.target = target;
      saveText(entry);
    }
    if (now.recovery) {
      const ids = [...entry.recoveries, now.recovery.id];
      if (
        entry.recoveries.includes(now.recovery.id) ||
        !isDeepStrictEqual(ids, item.recoveries)
      ) {
        return false;
      }
      entry.link = now.link;
      entry.opening_generation = now.row.generation;
      entry.recoveries = ids;
      entry.target = target;
      saveText(entry);
    }
    return (
      target === entry.target &&
      isDeepStrictEqual(entry.recoveries, item.recoveries)
    );
  }
  /**
   * As with a click, the hub asks only after it lost the reply. An answer that
   * was never admitted is refused for good instead of staying unknown.
   *
   * @param {any} data
   * @returns {Promise<Record<string,any>|null>}
   */
  async function textStatus(data) {
    if (
      data.root_dir !== root_dir ||
      !discordId(data.receipt) ||
      !present(data.event_id) ||
      Object.keys(data).length !== 4 ||
      data.channel !== 'discord'
    ) {
      return null;
    }
    const file = textFiles().find((name) =>
      name.endsWith('-' + data.receipt + '.json')
    );
    let entry = file && readText(file);
    if (!file || !entry) {
      return null;
    }
    if (!entry.answer && !entry.declined) {
      const item = await journalText(entry.hold);
      entry = readText(file);
      if (!entry) {
        return null;
      }
      if (!entry.answer && !entry.declined) {
        if (
          item.admission !== 'checking' ||
          item.event_id !== data.event_id ||
          !matchesText(entry.hold, item, entry)
        ) {
          return null;
        }
        entry.declined = data.event_id;
        saveText(entry);
      }
    }
    return (entry.answer?.event_id ?? entry.declined) === data.event_id
      ? {
          event_id: data.event_id,
          channel: 'discord',
          receipt: data.receipt,
          accepted: !!entry.answer
        }
      : null;
  }
  /** @param {any} item */
  function receiptOf(item) {
    const q = item.question;
    return {
      root_dir,
      channel: 'discord',
      receipt: item.message_id,
      event_id: item.event_id,
      text: item.body,
      answer_kind: item.answer_kind,
      guild_id: item.guild_id,
      thread_id: item.thread_id,
      user_id: item.user_id,
      key: q.key,
      kind: item.kind,
      action_key: q.action_key,
      fingerprint: q.fingerprint,
      turn: q.turn,
      round: q.round,
      question_state: q.state,
      bead_id: item.bead_id,
      ...pick(item, CONNECTION),
      ...(item.reference.kind === 'reply'
        ? { message_id: item.reference.message_id }
        : {})
    };
  }
  /** @param {any} item */
  async function questionProof(item) {
    const id = item.event_id;
    const [status, source] = await Promise.all([
      hub('delivery-status', { root_dir, id }),
      hub('get', { id })
    ]);
    const event = status?.events?.find((/** @type {any} */ e) => e.id === id);
    const journal = source?.event;
    const cut = boundary();
    const q = item.question;
    if (
      !cut ||
      !status?.ok ||
      status.version !== 1 ||
      status.mode !== 'discord_only' ||
      !['epoch', 'workspace_id', 'history_seq', 'hub_seq'].every(
        (k) => status[k] === /** @type {any} */ (cut)[k]
      ) ||
      !source?.ok ||
      journal?.id !== id ||
      journal?.source?.continuity !== true ||
      journal.source.agent !== item.agent ||
      !journal.reply_thread_text ||
      journal.worker?.root_dir !== root_dir ||
      journal.worker.attempt_id !== item.attempt_id ||
      journal.worker.bead_id !== item.bead_id ||
      journal.worker.action_key !== q.action_key ||
      journal.worker.failure ||
      journal.worker_fingerprint !== q.fingerprint ||
      journal.turn !== q.turn ||
      (journal.offset ?? null) !== q.offset ||
      event?.reply_current !== true ||
      event.delivery_mode !== 'discord_only' ||
      event.action_key !== q.action_key ||
      event.attempt_id !== item.attempt_id ||
      event.bead_id !== item.bead_id ||
      event.reply_decision ||
      String(event.thread_id) !== item.thread_id ||
      String(event.guild_id) !== item.guild_id ||
      ![event, journal].every(
        (e) =>
          e.key === q.key &&
          e.kind === 'question' &&
          e.reply_channel === 'discord' &&
          e.reply_id === item.message_id &&
          e.reply_receipt === item.message_id &&
          e.reply_user_id === item.user_id &&
          e.reply_text_sha256 === item.sha256 &&
          e.answer === 'waiting' &&
          e.reply === 'unknown' &&
          ['window_id', 'session_id', 'generation'].every(
            (key) => e[key] === item[key]
          )
      )
    ) {
      return false;
    }
    return item.kind === 'late_answer'
      ? item.agent === 'codex' && q.state === 'closed_unanswered'
      : item.kind === 'answer' &&
          q.state === 'open' &&
          event.question_state === 'open';
  }
  /** @param {any} item
   * @param {any} row */
  function questionMatches(item, row) {
    const q = item.question;
    const matches = Array.isArray(row.choices)
      ? row.choices.filter((/** @type {any} */ choice) => choice === item.body)
          .length
      : -1;
    return (
      !row.answered &&
      !row.decision &&
      !row.queued_decision &&
      row.turn === q.turn &&
      row.round === q.round &&
      row.question_id === q.key &&
      row.question_state === q.state &&
      row.event_id === item.event_id &&
      row.fingerprint === q.fingerprint &&
      present(q.fingerprint) &&
      present(q.key) &&
      present(q.action_key) &&
      Array.isArray(row.choices) &&
      row.choices.length > 0 &&
      row.choices.length <= 9 &&
      row.choices.every(present) &&
      new Set(row.choices).size === row.choices.length &&
      (item.answer_kind === 'option'
        ? matches === 1
        : item.answer_kind === 'free' && matches === 0)
    );
  }
  /** @param {any} data */
  async function admit(data) {
    const { event_id, receipt, channel, bead_id } = data;
    const name = { event_id, receipt, channel };
    const refused = { ...name, accepted: false };
    if (
      !discordId(receipt) ||
      !present(event_id) ||
      !present(bead_id) ||
      data.root_dir !== root_dir
    ) {
      return refused;
    }
    const file = textFile(bead_id, receipt);
    const initial = readText(file);
    if (
      !initial ||
      initial.declined ||
      initial.hold.text.kind === 'instruction'
    ) {
      return refused;
    }
    const digest = windowDigest(data);
    if (initial.answer) {
      return { ...name, accepted: initial.answer.digest === digest };
    }
    const item = await journalText(initial.hold);
    if (
      !item.question ||
      item.admission !== 'checking' ||
      !matchesText(initial.hold, item, initial) ||
      !isDeepStrictEqual(receiptOf(item), data) ||
      !(await questionProof(item))
    ) {
      return refused;
    }
    const observed = await lateQuestion(item);
    const entry = readText(file);
    if (entry?.answer) {
      return { ...name, accepted: entry.answer.digest === digest };
    }
    const now = currentText(initial.hold);
    const question = questionRow(item, now.row, observed);
    if (
      !entry ||
      entry.result ||
      entry.declined ||
      !sameDestination(entry, item, now) ||
      !questionMatches(item, question) ||
      answerHeld(data) ||
      blocked(data) ||
      pending.has(data.attempt_id) ||
      closing(now, entry.cleared)
    ) {
      return refused;
    }
    entry.answer = { event_id, digest, proof: answerProof(question) };
    saveText(entry);
    return { ...name, accepted: true };
  }
  /** @param {any} item */
  async function lateQuestion(item) {
    if (
      item.kind !== 'late_answer' ||
      controlOf(item.attempt_id)?.question_id
    ) {
      return null;
    }
    const proof = await hub('details', { id: item.event_id, full: true });
    const calls = proof?.details?.questions;
    if (
      !proof?.ok ||
      calls?.length !== 1 ||
      calls[0].multiSelect ||
      !Array.isArray(calls[0].options)
    ) {
      return null;
    }
    return calls[0].options.map((/** @type {any} */ o) => o.label);
  }
  /** @param {any} item
   * @param {any} row
   * @param {any} observed */
  function questionRow(item, row, observed) {
    if (item.kind !== 'late_answer' || row?.question_id) {
      return row;
    }
    if (
      !row ||
      !observed ||
      (row.event_id && row.event_id !== item.event_id) ||
      (row.fingerprint && row.fingerprint !== item.question.fingerprint)
    ) {
      return row;
    }
    return {
      ...row,
      question_id: item.question.key,
      question_state: item.question.state,
      event_id: item.event_id,
      fingerprint: item.question.fingerprint,
      choices: observed
    };
  }
  /** @param {any} request
   * @param {any} item
   * @param {any} observed */
  function canSend(request, item, observed) {
    const entry = recordFor(request);
    if (
      !entry ||
      entry.input ||
      entry.result ||
      !isDeepStrictEqual(entry.hold.text, request.text)
    ) {
      return false;
    }
    const now = currentText(request);
    if (
      !now.row ||
      now.busy ||
      now.wait ||
      closing(now, entry.cleared) ||
      !sameDestination(entry, item, now) ||
      (item.kind === 'instruction' &&
        now.row.active &&
        now.row.question_id &&
        now.row.question_state !== 'closed_unanswered') ||
      entry.link.attempt_id !== request.attempt_id ||
      entry.link.session_id !== request.session_id ||
      !isDeepStrictEqual(item.target.owner, request.owner) ||
      !Object.keys(request.target).every(
        (k) => k === 'input_gen' || request.target[k] === item.target[k]
      )
    ) {
      return false;
    }
    const question = questionRow(item, now.row, observed);
    if (
      item.kind !== 'instruction' &&
      (!entry.answer ||
        item.admission !== 'accepted' ||
        entry.answer.digest !== windowDigest(receiptOf(item)) ||
        !questionMatches(item, question) ||
        entry.answer.proof !== answerProof(question))
    ) {
      return false;
    }
    return !records(request.bead_id).some(
      (other) =>
        other.reservation !== entry.reservation &&
        occupied(other) &&
        (!other.result || other.result === 'unknown') &&
        (other.input ||
          other.result === 'unknown' ||
          (item.kind === 'instruction' && other.hold.text.seq < item.seq))
    );
  }
  /** @param {any} request
   * @param {any} result
   * @param {any} token */
  async function finishText(request, result, token) {
    const initial = recordFor(request);
    const refused = { state: 'refused' };
    if (
      !initial ||
      !isDeepStrictEqual(request, initial.hold) ||
      token !== initial.reservation ||
      !['refused', 'delivered', 'unknown', 'superseded'].includes(result)
    ) {
      return refused;
    }
    if (initial.result === result) {
      return { state: 'finished' };
    }
    const item = await journalText(request);
    const entry = recordFor(request);
    // The hub can rebind an opening or a limit recovery before requesting
    // a send ticket. The original hold still identifies a definite non-input.
    const never_sent =
      !entry?.input &&
      item.state === 'refused' &&
      item.cursor == null &&
      !item.send_id;
    if (
      !entry ||
      entry.reservation !== token ||
      !matchesText(request, item, entry) ||
      (entry.result && entry.result !== 'unknown' && entry.result !== result) ||
      (result === 'superseded'
        ? item.state !== 'refused' ||
          !['unlinked', 'target_changed'].includes(item.reason)
        : item.state !== result) ||
      (!never_sent &&
        (!isDeepStrictEqual(pick(item, CONNECTION), entry.link) ||
          windowDigest(item.target) !== entry.target)) ||
      (entry.input && entry.input.id !== item.send_id) ||
      (result === 'delivered' &&
        (!entry.input ||
          !Number.isSafeInteger(item.cursor) ||
          item.cursor < 0)) ||
      (result !== 'unknown' && taken(entry.link))
    ) {
      return refused;
    }
    entry.result = result;
    if (result === 'delivered') {
      entry.input.cursor = item.cursor;
    }
    saveText(entry);
    wake();
    return { state: 'finished' };
  }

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
      (attempt.session_id !== session_id &&
        !(
          request.decision &&
          session_id === null &&
          row?.phase === 'starting' &&
          row.startup_session_id === attempt.session_id
        )) ||
      !row ||
      row.version !== 1 ||
      row.root_dir !== root_dir ||
      row.bead_id !== bead_id ||
      row.session_id !== session_id ||
      (request.source !== 'discord' &&
        attempt.interactive?.pane_id &&
        attempt.interactive.pane_id !== target.pane) ||
      typeof row.active !== 'boolean' ||
      row.socket !== target.socket ||
      (request.source !== 'discord' && row.pane !== target.pane)
    ) {
      return { state: 'refused' };
    }
    const latest = latestImplementationAttempts(queue.attempts);
    if (
      Object.values(queue.attempts).some(
        (other) =>
          other.attempt_id !== id &&
          ((!!session_id && other.session_id === session_id) ||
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

  /** @param {any} request
   * @param {any} seat
   * @param {any} evidence */
  function ownsDialog(request, seat, evidence) {
    return (
      !!seat &&
      seat.bead_id === request.bead_id &&
      seat.session_id === request.session_id &&
      seat.attempt_id === request.attempt_id &&
      isDeepStrictEqual(seat.decision, request.decision) &&
      (!seat.request_id || seat.request_id === request.request_id) &&
      isDeepStrictEqual(privateRecord(seatFile(request.attempt_id)), seat) &&
      confirmedDialog(seat, evidence, request)
    );
  }
  /** @param {any} request */
  async function dialogTicket(request) {
    const existing = known(request, true);
    if (existing?.state !== 'reserved') {
      return existing || { state: 'refused' };
    }
    const seat = privateRecord(seatFile(request.attempt_id));
    if (!seat || (await ownerRefusal(request.bead_id))) {
      return { state: 'refused' };
    }
    const [state, evidence] = await Promise.all([
      readHub(request),
      dialogEvidence(seat)
    ]);
    const current = known(request, true);
    return state?.stage === 'reserved' &&
      state.reservation === existing.reservation &&
      current?.state === 'reserved' &&
      current.quiescent &&
      current.reservation === existing.reservation &&
      !refusal(request, inspect(request)) &&
      ownsDialog(request, seat, evidence)
      ? current
      : { state: 'refused' };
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

  /**
   * A live attempt settles through its own run, so an unreachable or slow
   * remote must not keep a message from it. An ended one depends on this.
   *
   * @param {any} request
   */
  async function publicationBefore({ attempt_id, bead_id, inactive }) {
    if (inactive) {
      return baseline(attempt_id, bead_id);
    }
    /** @type {NodeJS.Timeout|undefined} */
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, LIVE_BASELINE_MS, null);
    });
    try {
      return await Promise.race([baseline(attempt_id, bead_id), late]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** @param {any} request */
  async function reserve(request) {
    const prior = known(request, false);
    if (prior) {
      return request.decision && prior.state === 'reserved'
        ? dialogTicket(request)
        : prior;
    }
    if (taken(request)) {
      return { state: 'busy' };
    }
    const reason = refusal(request, inspect(request));
    if (reason) {
      return { state: reason };
    }
    if (request.source === 'discord' && (await ownerRefusal(request.bead_id))) {
      return { state: 'refused' };
    }
    const before = request.text ? await publicationBefore(request) : null;
    if (request.source === 'discord' && request.inactive && !before) {
      const attempt = store.readAttempt(
        root_dir,
        request.bead_id,
        request.attempt_id
      );
      if (!attempt || (attempt.repo && attempt.target_base)) {
        throw new Error('thread_baseline_unavailable');
      }
    }
    const state = await readHub(request);
    const item = request.text ? await journalText(request) : null;
    const seat = privateRecord(seatFile(request.attempt_id));
    const evidence =
      request.decision && seat ? await dialogEvidence(seat) : null;
    if (
      item &&
      item.kind !== 'instruction' &&
      (!item.question || !(await questionProof(item)))
    ) {
      return { state: 'refused' };
    }
    const observed = item ? await lateQuestion(item) : null;
    const duplicate = known(request, false);
    if (duplicate) {
      return request.decision && duplicate.state === 'reserved'
        ? dialogTicket(request)
        : duplicate;
    }
    if (state?.stage !== 'reserving') {
      return { state: 'refused' };
    }
    if (item && !canSend(request, item, observed)) {
      return { state: 'refused' };
    }
    if (
      !item &&
      request.operation.startsWith('close-') &&
      request.source !== 'user' &&
      textHeld(request, request.inactive ? 'restored' : 'close')
    ) {
      return { state: 'busy' };
    }
    if (
      request.decision &&
      (seat?.request_id || !ownsDialog(request, seat, evidence))
    ) {
      return { state: 'refused' };
    }
    if (
      !request.decision &&
      request.operation === 'answer' &&
      answerHeld(request)
    ) {
      return { state: 'busy' };
    }
    if (
      !request.decision &&
      dialogHeld(request) &&
      !(request.source === 'user' && request.operation.startsWith('close-')) &&
      !['screen', 'focus'].includes(request.operation)
    ) {
      return { state: 'busy' };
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
    const control = item ? controlOf(request.attempt_id) : null;
    const record = {
      request,
      reservation: randomUUID(),
      ...(item
        ? {
            before,
            turn: control?.turn ?? null,
            running: control?.state === 'running',
            started: Date.now()
          }
        : {}),
      held_control: null,
      result: null
    };
    if (!savePrivate(file, record, true)) {
      return { state: 'busy' };
    }
    if (request.decision) {
      savePrivate(seatFile(request.attempt_id), {
        ...seat,
        request_id: request.request_id
      });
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
    if (request.source === 'discord') {
      if (
        Object.keys(result).length !== 1 ||
        !['refused', 'uncertain', 'done'].includes(result.status) ||
        (!original && result.status !== 'refused') ||
        (original &&
          token !== original.reservation &&
          !(token === null && result.status === 'refused'))
      ) {
        return { state: 'refused' };
      }
      if (request.text && result.status !== 'refused') {
        const entry = recordFor(request);
        if (
          !entry ||
          !isDeepStrictEqual(request.text, entry.hold.text) ||
          entry.link.attempt_id !== request.attempt_id ||
          (entry.input && entry.input.id !== request.request_id)
        ) {
          return { state: 'refused' };
        }
        // Persist the human input before the short reservation becomes inert.
        entry.input = {
          id: request.request_id,
          inactive: request.inactive,
          at: original.started,
          turn: original.turn,
          running: original.running === true,
          before: original.before
        };
        saveText(entry);
      }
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
    if (
      (request.decision && result.status === 'refused') ||
      (original &&
        result.status === 'done' &&
        (request.decision || result.closed_by === 'user'))
    ) {
      const seat = privateRecord(seatFile(request.attempt_id));
      if (
        seat &&
        (seat.request_id === request.request_id ||
          (result.closed_by === 'user' &&
            seat.session_id === request.session_id &&
            seat.window_id === controlOf(request.attempt_id)?.window_id))
      ) {
        releaseDialog(seat);
      }
    }
    if (original && !request.inactive && !request.text) {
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
        (request.source === 'discord' && state.reservation !== reservation) ||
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
    if (fs.existsSync(dialogs)) {
      await Promise.allSettled(
        fs
          .readdirSync(dialogs)
          .filter((file) => file.endsWith('.json'))
          .map(async (file) => {
            const seat = privateRecord(path.join(dialogs, file));
            if (seat && (!subject || matches(seat, subject))) {
              const status = await hub('delivery-status', {
                root_dir,
                id: seat.event_id
              });
              reconcileDialog(seat, status);
            }
          })
      );
    }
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
    limitStop,
    permittedChild,
    textHeld,
    answerHeld,
    refreshDialog,
    textStatus,
    admit,
    dialogStatus,
    admitDialog,
    /** @param {any} row */
    observedText(row) {
      if (!row.active || !['idle', 'limited'].includes(row.state)) {
        return;
      }
      for (const file of textFiles(row.bead_id)) {
        let entry;
        try {
          entry = readText(file);
        } catch {
          // A corrupt receipt fences launch, but cannot interrupt observation.
          continue;
        }
        if (
          entry?.result === 'delivered' &&
          !entry.released &&
          !entry.input.inactive &&
          isDeepStrictEqual(entry.link, pick(row, CONNECTION)) &&
          (row.turn !== entry.input.turn ||
            (entry.input.running &&
              Number.isSafeInteger(entry.input.cursor) &&
              Number.isSafeInteger(row.cursor) &&
              row.cursor > entry.input.cursor) ||
            (entry.answer && row.event_id !== entry.answer.event_id))
        ) {
          entry.released = true;
          saveText(entry);
        }
      }
    },
    pendingTexts() {
      /** @type {any[]} */
      const entries = [];
      for (const file of textFiles()) {
        try {
          const entry = readText(file);
          if (entry?.result === 'delivered' && !entry.released) {
            entries.push(entry);
          }
        } catch {
          // The file still fences its own issue through textHeld.
        }
      }
      return entries;
    },
    /** @param {any} entry */
    textCurrent(entry) {
      const now = currentText(entry.hold);
      return (
        !!now.row &&
        !now.row.active &&
        !now.row.request &&
        isDeepStrictEqual(now.link, entry.link) &&
        now.row.worktree === entry.folder &&
        isDeepStrictEqual(entry, recordFor(entry.hold)) &&
        records(entry.hold.bead_id).every(
          (item) => !occupied(item) || item.result === 'delivered'
        )
      );
    },
    /** @param {any} entry
     * @param {'notified'|'released'} field
     */
    markText(entry, field) {
      const current = recordFor(entry.hold);
      if (!isDeepStrictEqual(current, entry) || current[field]) {
        return false;
      }
      current[field] = true;
      saveText(current);
      return true;
    },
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
     * @param {(id:string,bead_id:string)=>any} [snapshot]
     * @param {(bead_id:string)=>Promise<string|null>} [refuse]
     */
    connectScheduler(busy, settled, snapshot, refuse) {
      operating = busy;
      wake = settled;
      if (snapshot) {
        baseline = snapshot;
      }
      if (refuse) {
        ownerRefusal = refuse;
      }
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
        inspect_only &&
        root === root_dir &&
        request.workspace_id === workspace_id &&
        request.operation === 'dialog'
      ) {
        return { ...echo, request_id: null, ...(await inspectDialog(request)) };
      }
      if (
        root === root_dir &&
        request.workspace_id === workspace_id &&
        textRequest(request)
      ) {
        if (request.operation === 'lookup' && inspect_only) {
          return {
            ...echo,
            workspace_id,
            bead_id: request.bead_id,
            request_id: null,
            attempt_id: null,
            ...(await lookupText(request))
          };
        }
        if (request.operation === 'hold' && !inspect_only) {
          const answer =
            action === 'reserve'
              ? await holdText(request)
              : action === 'status'
                ? heldResponse(recordFor(request), request, true)
                : await finishText(request, result, reservation);
          return { ...echo, ...answer };
        }
      }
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
          ? request.decision
            ? await dialogTicket(request)
            : known(request, true) || { state: 'refused' }
          : action === 'reserve'
            ? await reserve(request)
            : await finish(request, result, reservation);
      return { ...echo, ...response };
    }
  };
}
