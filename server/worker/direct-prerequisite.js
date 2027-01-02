/**
 * @import {DirectRegistration,DirectWait,Queue} from './queue-store.js'
 * @import {SchedulerDeps} from './scheduler.js'
 * @typedef {Record<string,any>} Payload
 * @typedef {{owner_root:string,status:string,close_reason?:unknown,metadata?:Payload}} Facts
 * @typedef {(id:string,facts:Facts,effect:string)=>Promise<string|null>} Effect
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { callPrerequisiteHub, validRequestId } from '../ws/direct-session.js';
import { foreignOwnerRoot, prefixOfBeadId } from './foreign-blocker-status.js';
import {
  hasDeferReason,
  prerequisiteCompleted,
  relations,
  targetFacts
} from './prerequisite-handoff.js';
import { activeDirectWait } from './queue-actions.js';

const BEAD = /^[A-Za-z0-9][A-Za-z0-9_.-]*-[A-Za-z0-9][A-Za-z0-9.]*$/;
const SESSION =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INPUT_CODES = [
  'busy',
  'user_typing',
  'modal_blocked',
  'startup_screen',
  'relay_unconfirmed',
  'not_confirmed',
  'interrupted'
];
// Only codes in direct_prerequisite v1 may leave the private hub response.
const HUB_CODES = new Set([
  ...INPUT_CODES,
  'bad_request',
  'conflict',
  'request_missing',
  'evidence_invalid',
  'approval_invalid',
  'workspace_changed',
  'worker_owned',
  'claim_mismatch',
  'account_changed',
  'process_remains',
  'ambiguous_target',
  'state_changed',
  'observe_only',
  'frozen',
  'cancelled',
  'reconcile_request',
  'not_resumable',
  'start_failed'
]);
const SLOT_TIMEOUT = 600000;
/** @type {Set<string>} */
const submitting = new Set();
const LOOKUP_DELAY = 300000;
const WAIT_CODES = new Set([
  'not_closed',
  'not_landed',
  'not_deployed',
  'lookup_failed'
]);
const TABLE_QUERY =
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='direct_prerequisites'";
const require = createRequire(import.meta.url);

/** @param {any} value
 * @param {string[]} keys */
function fields(value, keys) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

/** @param {any} value */
function absolute(value) {
  return (
    typeof value === 'string' &&
    path.isAbsolute(value) &&
    path.resolve(value) === value &&
    !value.includes('\0')
  );
}

/** @param {any} body */
export function validDirectRequest(body) {
  const base = [
    'version',
    'operation',
    'root_dir',
    'bead_id',
    'round',
    'request_id'
  ];
  if (
    !body ||
    body.version !== 1 ||
    !absolute(body.root_dir) ||
    !Number.isSafeInteger(body.round) ||
    body.round < 1 ||
    typeof body.bead_id !== 'string' ||
    body.bead_id.length > 80 ||
    !BEAD.test(body.bead_id) ||
    !validRequestId(body.request_id)
  ) {
    return false;
  }
  const { evidence, prerequisites, readback } = body;
  switch (body.operation) {
    case 'status':
      return fields(body, base);
    case 'register':
      return (
        fields(body, [...base, 'evidence', 'prerequisites']) &&
        fields(evidence, ['path', 'sha256']) &&
        absolute(evidence.path) &&
        typeof evidence.sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(evidence.sha256) &&
        Array.isArray(prerequisites) &&
        prerequisites.length > 0 &&
        prerequisites.every(
          (/** @type {any} */ item) =>
            fields(item, ['root_dir', 'bead_id', 'effect']) &&
            absolute(item.root_dir) &&
            typeof item.bead_id === 'string' &&
            BEAD.test(item.bead_id) &&
            item.bead_id !== body.bead_id &&
            ['closed', 'landed', 'deployed'].includes(item.effect)
        ) &&
        new Set(prerequisites.map((/** @type {any} */ item) => item.bead_id))
          .size === prerequisites.length
      );
    case 'cancel':
      return (
        fields(body, [...base, 'mode']) &&
        ['cancel', 'freeze', 'thaw'].includes(body.mode)
      );
    case 'claim':
      return (
        fields(body, [
          ...base,
          'reservation_id',
          'session_id',
          'phase',
          ...(body.phase === 'confirm' ? ['readback'] : [])
        ]) &&
        validRequestId(body.reservation_id) &&
        typeof body.session_id === 'string' &&
        SESSION.test(body.session_id) &&
        (body.phase === 'reserve' ||
          (body.phase === 'confirm' &&
            fields(readback, ['status', 'session_id']) &&
            readback.status === 'in_progress' &&
            readback.session_id === body.session_id))
      );
    default:
      return false;
  }
}

/** @param {Payload} row */
function registration(row) {
  const { root_dir, bead_id, round, request_id, evidence, prerequisites } = row;
  return {
    version: 1,
    operation: 'register',
    root_dir,
    bead_id,
    round,
    request_id,
    evidence,
    prerequisites
  };
}

/** @param {Payload} hub
 * @returns {DirectRegistration} */
function waitIdentity(hub) {
  const {
    bead_id,
    request_id,
    round,
    evidence,
    prerequisites,
    agent,
    original_session_id
  } = hub;
  return {
    bead_id,
    request_id,
    round,
    evidence,
    prerequisites,
    agent,
    original_session_id
  };
}

/**
 * A missing file or table proves absence. An inaccessible, locked or malformed
 * ledger proves nothing. Never construct a hub journal on the reader path.
 *
 * @param {string} root
 * @param {string} [state_dir]
 * @param {string} [only_bead] - A malformed row makes just this issue unknown.
 * @returns {Payload[]|null}
 */
export function readDirectLedger(
  root,
  state_dir = process.env.SESSION_HUB_STATE_DIR ||
    path.join(
      process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
      'session-hub'
    ),
  only_bead
) {
  const dir = path.join(state_dir, 'delivery');
  const file = path.join(dir, 'v1.sqlite');
  try {
    for (const name of [dir, file]) {
      const stat = fs.lstatSync(name, { throwIfNoEntry: false });
      if (!stat) {
        return [];
      }
      if (
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        (name === file
          ? !stat.isFile() || stat.nlink !== 1
          : !stat.isDirectory())
      ) {
        return null;
      }
    }
    // node:sqlite warns on stderr when first loaded, so only a present ledger
    // pays for it. Processes that merely import this module stay quiet.
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (!db.prepare(TABLE_QUERY).get()) {
        return [];
      }
      const statement = db.prepare(
        'SELECT bead,round,body FROM direct_prerequisites WHERE root=?' +
          (only_bead === undefined ? '' : ' AND bead=?') +
          ' ORDER BY bead,round'
      );
      statement.setReadBigInts(true);
      const rows =
        only_bead === undefined
          ? statement.all(root)
          : statement.all(root, only_bead);
      /** @type {Set<string>} */
      const invalid = new Set();
      /** @type {Payload[]} */
      const valid = [];
      for (const { bead, round, body } of rows) {
        if (typeof bead !== 'string') {
          continue;
        }
        try {
          const row = JSON.parse(String(body));
          if (
            row?.version !== 1 ||
            row.root_dir !== root ||
            row.bead_id !== bead ||
            !validDirectRequest(registration(row)) ||
            BigInt(row.round) !== round ||
            !['claude', 'codex', 'agy'].includes(row.agent) ||
            !SESSION.test(row.original_session_id) ||
            !SESSION.test(row.session_id) ||
            typeof row.frozen !== 'boolean' ||
            typeof row.state !== 'string' ||
            (row.reservation_id !== null && !validRequestId(row.reservation_id))
          ) {
            invalid.add(bead);
          } else {
            valid.push(row);
          }
        } catch {
          invalid.add(bead);
        }
      }
      // A bad newer round must not expose an older registration for recovery.
      if (only_bead !== undefined && invalid.has(only_bead)) {
        return null;
      }
      return valid.filter((row) => !invalid.has(row.bead_id));
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** @param {string} from
 * @param {unknown} rows */
function blocks(from, rows) {
  return new Set(
    [...relations(rows, from)]
      .filter(([, type]) => type === 'blocks')
      .map(([id]) => id)
  );
}

/**
 * An added dependency needs normal closure. Removing either view of an
 * approved edge cannot silently drop its stronger landing/deploy condition.
 *
 * @param {string} root
 * @param {DirectRegistration['prerequisites']} needs
 * @param {unknown} shown
 * @param {unknown} listed
 * @param {(id:string)=>Promise<Facts>} factsFor
 * @param {Effect} effectFor
 */
export async function directConditions(
  root,
  needs,
  shown,
  listed,
  factsFor,
  effectFor
) {
  const declared = new Map(needs.map((item) => [item.bead_id, item]));
  const a = blocks(root, shown);
  const b = blocks(root, listed);
  /** @type {DirectWait['reasons']} */
  const reasons = [];
  let attention = false;
  for (const bead_id of new Set([...declared.keys(), ...a, ...b])) {
    const need = declared.get(bead_id);
    /** @type {string|null} */
    let code = null;
    if (!a.has(bead_id) || !b.has(bead_id)) {
      code = 'edge_changed';
    } else {
      try {
        const facts = await factsFor(bead_id);
        if (need && need.root_dir !== facts.owner_root) {
          code = 'owner_changed';
        } else if (facts.status !== 'closed') {
          code = 'not_closed';
        } else if (!prerequisiteCompleted(facts, !!need)) {
          code = 'closure_unconfirmed';
        } else if (need && need.effect !== 'closed') {
          code = await effectFor(bead_id, facts, need.effect);
        }
      } catch {
        code = 'lookup_failed';
      }
    }
    if (code) {
      reasons.push({ bead_id, code });
      if (!WAIT_CODES.has(code)) {
        attention = true;
      }
    }
  }
  return { reasons, attention };
}

/** @param {Payload|null} reply
 * @param {number} at
 * @returns {Partial<DirectWait>} */
export function deliveryUpdate(reply, at) {
  if (reply?.state === 'cancelled') {
    return { state: 'cancelled', slot: false, hub_cancel_pending: false };
  }
  if (reply?.state === 'blocked') {
    return { state: 'attention', slot: false, blocked: true };
  }
  if (
    reply?.state === 'delivered' &&
    reply.outcome === 'completed' &&
    SESSION.test(reply.session_id)
  ) {
    return {
      state: 'delivered',
      session_id: reply.session_id,
      delivered_at: at,
      slot: true
    };
  }
  if (
    reply &&
    ['waiting', 'ready'].includes(reply.state) &&
    reply.outcome === 'in_progress' &&
    INPUT_CODES.includes(reply.code)
  ) {
    return { state: 'input', slot: false };
  }
  return { state: 'unknown', slot: true };
}

/** @param {Payload} issue */
function held(issue) {
  return (
    Object.hasOwn(issue.metadata || {}, 'awaiting_user') ||
    Object.hasOwn(issue.metadata || {}, 'external_wait') ||
    hasDeferReason(issue.defer) ||
    ['closed', 'deferred'].includes(issue.status)
  );
}

/** @param {Payload} row
 * @param {Payload} other */
function matches(row, other) {
  return (
    row.round === other.round &&
    row.request_id === other.request_id &&
    isDeepStrictEqual(row.evidence, other.evidence) &&
    isDeepStrictEqual(row.prerequisites, other.prerequisites)
  );
}

/**
 * @param {SchedulerDeps} deps
 * @param {{now:()=>number,parseSessionRef:typeof import('./session-ref.js').parseSessionRef, changed:(root:string)=>void, available:(root:string,q:Queue,row:DirectWait)=>boolean, busy:(root:string,id:string)=>boolean,effect:Effect}} hooks
 */
export function createDirectPrerequisites(deps, hooks) {
  const { runHub, bd } = deps;
  const { now, parseSessionRef } = hooks;
  /** @param {Payload} issue
   * @param {string} agent
   * @param {string} session_id */
  function owns(issue, agent, session_id) {
    const ref = issue.metadata?.session_ref;
    const last = parseSessionRef(ref).at(-1);
    return (
      last?.provider === agent &&
      last.session_id === session_id &&
      last.index === ref.split('; ').length - 1
    );
  }
  const store =
    /** @type {ReturnType<typeof import('./queue-store.js').createQueueStore>} */ (
      deps.store
    );
  /** @param {string} root */
  const snapshot = (root) => store.snapshot(root, { strict: true });
  /** @param {string} root */
  const ledger = (root) => readDirectLedger(root, deps.directLedgerDir);
  /** @param {string} root
   * @param {string} id */
  function lookup(root, id) {
    const rows = readDirectLedger(root, deps.directLedgerDir, id);
    return rows === null ? null : rows.at(-1);
  }
  /** @param {string} id */
  async function readIssue(id) {
    const issue = await bd.readIssue?.(id);
    if (!issue || issue.id !== id || typeof issue.status !== 'string') {
      throw new Error('issue unavailable');
    }
    return issue;
  }
  /** @param {string} root
   * @param {DirectWait} before
   * @param {Partial<DirectWait>} patch
   * @param {string} [notice] */
  function update(root, before, patch, notice) {
    const send = notice !== undefined && !before.notified.includes(notice);
    if (send) {
      patch.notified = [...before.notified, notice];
    }
    const result = store.updateDirectPrerequisite(root, before, patch);
    if (!result.ok) {
      return false;
    }
    if (result.queue.revision !== snapshot(root).revision) {
      return false;
    }
    if (send && notice !== undefined) {
      void Promise.resolve()
        .then(() =>
          deps.notify?.directPrerequisite?.({
            bead_id: before.bead_id,
            code: notice,
            next: 'check_session'
          })
        )
        .catch(() => {});
    }
    if (
      !isDeepStrictEqual(
        before,
        result.queue.direct_prerequisites[before.bead_id]
      )
    ) {
      hooks.changed(root);
    }
    return true;
  }

  /** @param {string} root
   * @param {Payload} body
   * @param {Payload} hub
   * @param {boolean} recovery */
  async function register(root, body, hub, recovery) {
    const id = body.bead_id;
    if (!matches(hub, body)) {
      return 'conflict';
    }
    if (!runHub) {
      return 'unknown';
    }
    if (
      hub.frozen ||
      hub.state !== 'registered' ||
      hub.reservation_id !== null
    ) {
      return 'refused';
    }
    const checked = await callPrerequisiteHub(
      runHub,
      'check',
      root,
      registration(hub),
      { evidence: hub.evidence, prerequisites: hub.prerequisites }
    );
    if (checked?.outcome !== 'completed') {
      return checked?.outcome === 'refused' ? 'refused' : 'unknown';
    }
    const issue = await readIssue(id);
    if (
      held(issue) ||
      !owns(issue, hub.agent, hub.original_session_id) ||
      issue.status !== (recovery ? 'open' : 'in_progress')
    ) {
      return 'refused';
    }
    const declared = new Set(
      hub.prerequisites.map((/** @type {Payload} */ p) => p.bead_id)
    );
    const shown = blocks(id, issue.dependencies);
    const listed = blocks(id, await bd.listDeps?.(id));
    if (
      !isDeepStrictEqual(shown, declared) ||
      !isDeepStrictEqual(listed, declared)
    ) {
      return 'refused';
    }
    for (const need of hub.prerequisites) {
      const foreign =
        prefixOfBeadId(need.bead_id) !== prefixOfBeadId(id) ||
        issue.dependencies.some(
          (/** @type {Payload} */ edge) =>
            (edge.id || edge.depends_on_id) === need.bead_id &&
            edge.external === true
        );
      const owner = foreign ? await foreignOwnerRoot(need.bead_id, root) : root;
      if (!owner) {
        return 'unknown';
      }
      if (owner !== need.root_dir) {
        return 'conflict';
      }
    }
    const { registrationSeats } = await import('./queue-registration.js');
    const current = lookup(root, id);
    if (
      !current ||
      !matches(hub, current) ||
      current.frozen ||
      current.state !== 'registered' ||
      current.reservation_id !== null
    ) {
      return current === null ? 'unknown' : 'refused';
    }
    const q = snapshot(root);
    const previous = q.direct_prerequisites[id];
    if (previous && activeDirectWait(q, id)) {
      return matches(previous, body) ? 'existing' : 'conflict';
    }
    if (hooks.busy(root, id)) {
      return 'conflict';
    }
    const choice = registrationSeats(
      root,
      q,
      [id],
      {
        expected_revision: q.revision,
        waits: [...shown].map((blocker) => ({ blocker, blockee: id }))
      },
      store
    );
    if ('error' in choice) {
      return 'conflict';
    }
    const result = store.registerDirectPrerequisite(
      root,
      q.revision,
      {
        ...waitIdentity(hub),
        ...(typeof issue.assignee === 'string'
          ? { observed_owner: issue.assignee }
          : {})
      },
      choice,
      recovery
    );
    if (!result.ok) {
      return 'conflict';
    }
    hooks.changed(root);
    if (!recovery) {
      void checkDirectPrerequisites(root).catch(() => {});
    }
    return 'registered';
  }

  /** @param {string} root
   * @param {DirectWait} row
   * @param {Payload} issue */
  async function conditions(root, row, issue) {
    const id = row.bead_id;
    const listed = await bd.listDeps?.(id);
    return directConditions(
      id,
      row.prerequisites,
      issue.dependencies,
      listed,
      async (target) => {
        const external =
          prefixOfBeadId(target) !== prefixOfBeadId(id) ||
          issue.dependencies.some(
            (/** @type {Payload} */ edge) =>
              (edge.id || edge.depends_on_id) === target &&
              edge.external === true
          );
        return targetFacts(bd, root, id, target, external);
      },
      hooks.effect
    );
  }

  /** @param {string} root
   * @param {DirectWait} row */
  async function propagate(root, row) {
    if (!runHub || !row.hub_cancel_pending) {
      return;
    }
    const result = await callPrerequisiteHub(runHub, 'cancel', root, row, {
      mode: 'cancel'
    });
    if (
      result?.outcome === 'completed' &&
      ['cancelled', 'claimed'].includes(result.state)
    ) {
      update(root, row, { hub_cancel_pending: false });
    }
  }

  /** @param {string} root
   * @param {Payload} hub
   * @param {boolean} recovered */
  async function retireMissing(root, hub, recovered) {
    const saved = store.retireDirectRegistration(
      root,
      waitIdentity(hub),
      recovered
    );
    if (!saved.ok) {
      return 'conflict';
    }
    const row = saved.queue.direct_prerequisites[hub.bead_id];
    if (recovered) {
      update(root, row, {}, 'registration_failed');
    }
    await propagate(root, snapshot(root).direct_prerequisites[row.bead_id]);
    return 'cancelled';
  }

  /** @param {string} root
   * @param {DirectWait} row */
  async function cancel(root, row) {
    if (!update(root, row, { state: 'cancelled' })) {
      return 'conflict';
    }
    await propagate(root, snapshot(root).direct_prerequisites[row.bead_id]);
    return 'cancelled';
  }

  /**
   * A hold that was undone between two scans still ends the round. The history
   * read is slow, so an unchanged issue is not read twice.
   *
   * @param {DirectWait} row
   * @param {Payload} issue
   */
  async function heldMeanwhile(row, issue) {
    return (
      (!issue.updated_at || row.hold_checked !== issue.updated_at) &&
      (await bd.heldSinceRelease?.(row.bead_id)) === true
    );
  }

  /** @param {string} root
   * @param {DirectWait} row
   * @param {Payload} body */
  async function claim(root, row, body) {
    const { bead_id: id, session_id, reservation_id } = body;
    if (
      row.reservation_id !== reservation_id ||
      row.frozen ||
      row.state === 'cancelled'
    ) {
      return 'refused';
    }
    if (row.state === 'claimed') {
      return row.session_id === session_id ? 'claimed' : 'conflict';
    }
    if (row.state === 'claiming' && row.session_id !== session_id) {
      return 'conflict';
    }
    const issue = await readIssue(id);
    const confirm = body.phase === 'confirm';
    const taking = row.state === 'claiming';
    const original = owns(issue, row.agent, row.original_session_id);
    if (
      held(issue) ||
      store.humanWaitBlocked(root, id) ||
      (!original && !(taking && owns(issue, row.agent, session_id)))
    ) {
      await cancel(root, row);
      return 'refused';
    }
    const reasons =
      confirm || taking ? [] : (await conditions(root, row, issue)).reasons;
    const hub = lookup(root, id);
    if (hub === null) {
      return 'unknown';
    }
    if (
      !hub ||
      !matches(row, hub) ||
      hub.frozen ||
      hub.reservation_id !== reservation_id ||
      hub.session_id !== session_id ||
      !['delivered', 'claiming'].includes(hub.state) ||
      (taking && row.session_id !== session_id)
    ) {
      return 'refused';
    }
    if (confirm) {
      if (
        !taking ||
        hub.state !== 'claiming' ||
        issue.status !== 'in_progress' ||
        !owns(issue, row.agent, session_id)
      ) {
        return 'refused';
      }
      return update(root, row, { state: 'claimed' }) ? 'claimed' : 'conflict';
    }
    if (taking) {
      return 'claiming';
    }
    // Arrival is irreversible. A new blocker releases capacity, but never
    // allows another delivery or a handoff based on the old window alone.
    /** @param {DirectWait['reasons']} blockers */
    function refuseDelivered(blockers) {
      update(root, row, {
        state: 'delivered',
        session_id,
        delivered_at: row.delivered_at ?? now(),
        slot: false,
        reasons: blockers
      });
      return 'refused';
    }
    if (
      reasons.length ||
      issue.status !== 'open' ||
      !original ||
      hooks.busy(root, id)
    ) {
      return refuseDelivered(reasons);
    }
    const current = await readIssue(id);
    if (
      held(current) ||
      current.status !== 'open' ||
      !owns(current, row.agent, row.original_session_id) ||
      store.humanWaitBlocked(root, id) ||
      (await heldMeanwhile(row, current))
    ) {
      await cancel(root, row);
      return 'refused';
    }
    const fresh = lookup(root, id);
    if (
      !fresh ||
      !matches(row, fresh) ||
      fresh.frozen ||
      fresh.session_id !== session_id ||
      fresh.reservation_id !== reservation_id ||
      !['delivered', 'claiming'].includes(fresh.state)
    ) {
      return fresh === null ? 'unknown' : 'refused';
    }
    if (
      !isDeepStrictEqual(
        blocks(id, current.dependencies),
        blocks(id, issue.dependencies)
      )
    ) {
      return refuseDelivered((await conditions(root, row, current)).reasons);
    }
    if (hooks.busy(root, id)) {
      return refuseDelivered([]);
    }
    return update(root, row, {
      state: 'claiming',
      reasons: [],
      session_id,
      slot: true,
      claiming_at: now()
    })
      ? 'claiming'
      : 'conflict';
  }

  /** @param {string} root
   * @param {Payload} body
   * @returns {Promise<Payload>} */
  async function directPrerequisite(root, body) {
    const { operation, bead_id, round, request_id } = body;
    const key = { ok: true, operation, version: 1, bead_id, round, request_id };
    /** @param {string} outcome */
    const reply = (outcome) => ({ ...key, outcome });
    try {
      if (!store.directPrerequisitesAvailable(root)) {
        return reply('unknown');
      }
      const q = snapshot(root);
      const row = q.direct_prerequisites[bead_id];
      if (
        operation === 'register' &&
        row &&
        !activeDirectWait(q, bead_id) &&
        round <= row.round
      ) {
        return reply('refused');
      }
      if (!row || (round > row.round && !activeDirectWait(q, bead_id))) {
        const hub = lookup(root, bead_id);
        if (hub === null) {
          return reply('unknown');
        }
        if (hub && (round !== hub.round || request_id !== hub.request_id)) {
          return reply('conflict');
        }
        if (operation === 'status') {
          return reply('missing');
        }
        if (
          operation === 'cancel' &&
          body.mode === 'cancel' &&
          hub?.state === 'registered'
        ) {
          return reply(await retireMissing(root, hub, false));
        }
        if (operation !== 'register' || !hub) {
          return reply('refused');
        }
        return reply(await register(root, body, hub, false));
      }
      if (row.round !== round || row.request_id !== request_id) {
        return reply('conflict');
      }
      if (operation === 'register') {
        return reply(matches(row, body) ? 'existing' : 'conflict');
      }
      if (operation === 'status') {
        return {
          ...reply('matched'),
          state: row.state,
          frozen: row.frozen,
          ...(activeDirectWait(q, bead_id) ? { position: row.seat } : {})
        };
      }
      if (operation === 'claim') {
        return reply(await claim(root, row, body));
      }
      if (row.state === 'claimed') {
        return reply('refused');
      }
      if (row.state === 'cancelled') {
        return reply(body.mode === 'cancel' ? 'cancelled' : 'refused');
      }
      if (body.mode === 'cancel') {
        return reply(await cancel(root, row));
      }
      if (row.handoff_freeze || row.state === 'claiming') {
        return reply('refused');
      }
      const freeze = body.mode === 'freeze';
      if (!freeze && row.freezes.at(-1) !== request_id) {
        return reply('conflict');
      }
      if (freeze && row.freezes.includes(request_id) && !row.frozen) {
        return reply('refused');
      }
      if (!runHub) {
        return reply('unknown');
      }
      if (
        freeze &&
        !row.frozen &&
        !update(root, row, {
          frozen: true,
          slot: false,
          freezes: [...row.freezes, request_id]
        })
      ) {
        return reply('conflict');
      }
      const result = await callPrerequisiteHub(runHub, 'cancel', root, row, {
        mode: body.mode
      });
      if (!result || result.outcome !== 'completed') {
        return reply('unknown');
      }
      if (freeze) {
        return reply(result.state === 'frozen' ? 'frozen' : 'refused');
      }
      if (
        !result.state ||
        ['frozen', 'cancelled', 'claimed'].includes(result.state)
      ) {
        return reply('refused');
      }
      return reply(
        update(root, row, { frozen: false }) ? 'thawed' : 'conflict'
      );
    } catch {
      return reply('unknown');
    }
  }

  /** @param {string} root
   * @param {DirectWait} row
   * @param {Payload|null} reply */
  function settle(root, row, reply) {
    const at = now();
    const patch = deliveryUpdate(reply, row.delivered_at ?? at);
    if (
      patch.state === 'delivered' &&
      at - (patch.delivered_at ?? at) >= SLOT_TIMEOUT
    ) {
      update(
        root,
        row,
        {
          ...patch,
          slot: false,
          reasons: [{ bead_id: row.bead_id, code: 'claim_pending' }]
        },
        'claim_pending'
      );
      return;
    }
    const expired = at - (row.sent_at ?? at) >= SLOT_TIMEOUT;
    if (patch.state === 'unknown' && expired) {
      patch.slot = false;
    }
    const code = patch.blocked
      ? reply && HUB_CODES.has(reply.code)
        ? reply.code
        : 'hub_blocked'
      : patch.state === 'input'
        ? reply?.code
        : patch.state === 'unknown'
          ? 'delivery_unknown'
          : null;
    patch.reasons = code ? [{ bead_id: row.bead_id, code }] : [];
    update(
      root,
      row,
      patch,
      patch.blocked || (expired && patch.state === 'unknown') ? code : undefined
    );
  }

  /**
   * Keep the first failure across restarts and across both reads around a
   * reservation. A successful pass ends the interval, even if still blocked.
   *
   * @param {string} root
   * @param {DirectWait} row
   * @param {Partial<DirectWait>} [patch]
   */
  function lookupFailed(root, row, patch = {}) {
    const since = patch.lookup_failed_at ?? row.lookup_failed_at ?? now();
    const overdue = now() - since >= LOOKUP_DELAY;
    update(
      root,
      row,
      {
        ...patch,
        state: overdue ? 'attention' : 'waiting',
        slot: false,
        lookup_failed_at: since,
        reasons: patch.reasons ?? [
          { bead_id: row.bead_id, code: 'lookup_failed' }
        ]
      },
      overdue ? 'lookup_failed' : undefined
    );
  }

  /** @param {string} root
   * @param {DirectWait} row */
  function yieldExpiredSlot(root, row) {
    const claim = row.state === 'claiming' || row.state === 'delivered';
    const started =
      row.claiming_at ?? row.delivered_at ?? row.sent_at ?? row.added_at;
    if (now() - started < SLOT_TIMEOUT) {
      return;
    }
    const code = claim ? 'claim_pending' : 'delivery_unknown';
    const blockers = claim
      ? row.reasons.filter((reason) => reason.code !== code)
      : [];
    update(
      root,
      row,
      { slot: false, reasons: [...blockers, { bead_id: row.bead_id, code }] },
      code
    );
  }

  /** @param {string} root
   * @param {DirectWait} row */
  async function inspect(root, row) {
    const id = row.bead_id;
    if (row.state === 'cancelled') {
      await propagate(root, row);
      return;
    }
    if (row.state === 'claimed') {
      if (
        row.held_lane &&
        !['in_progress', 'resolved'].includes((await readIssue(id)).status)
      ) {
        update(root, row, { held_lane: null });
      }
      return;
    }
    const issue = await readIssue(id);
    const claiming = row.state === 'claiming';
    if (
      held(issue) ||
      store.humanWaitBlocked(root, id) ||
      (!owns(issue, row.agent, row.original_session_id) &&
        !(
          claiming &&
          row.session_id &&
          owns(issue, row.agent, row.session_id)
        )) ||
      (!claiming &&
        issue.status === 'in_progress' &&
        (row.released ||
          row.recovered ||
          (row.observed_owner !== undefined &&
            issue.assignee !== row.observed_owner))) ||
      Object.values(snapshot(root).attempts).some(
        (a) => a.bead_id === id && a.status === 'running'
      )
    ) {
      await cancel(root, row);
      return;
    }
    const hub = lookup(root, id);
    if (hub?.state === 'cancelled' && matches(row, hub)) {
      update(root, row, { state: 'cancelled', hub_cancel_pending: false });
      return;
    }
    if (row.frozen || !runHub) {
      return;
    }
    if (claiming || row.state === 'delivered') {
      if (
        claiming &&
        hub?.state === 'claimed' &&
        !hub.frozen &&
        matches(row, hub) &&
        hub.agent === row.agent &&
        hub.original_session_id === row.original_session_id &&
        row.reservation_id &&
        hub.reservation_id === row.reservation_id &&
        row.session_id &&
        hub.session_id === row.session_id &&
        issue.status === 'in_progress' &&
        owns(issue, row.agent, row.session_id)
      ) {
        update(root, row, { state: 'claimed' });
      } else {
        yieldExpiredSlot(root, row);
      }
      return;
    }
    if (row.reservation_id && submitting.has(row.reservation_id)) {
      return;
    }
    if (row.state === 'reserved' || row.state === 'unknown') {
      // The hub binds the reservation before any window operation. A matching
      // unbound registration proves this submission never reached that step.
      if (
        !row.reservation_id ||
        hub?.state !== 'registered' ||
        hub.reservation_id !== null ||
        hub.frozen ||
        hub.agent !== row.agent ||
        hub.original_session_id !== row.original_session_id ||
        !matches(row, hub)
      ) {
        settle(
          root,
          row,
          await callPrerequisiteHub(runHub, 'status', root, row)
        );
        return;
      }
      if (!update(root, row, { state: 'waiting', slot: false, reasons: [] })) {
        return;
      }
      row = snapshot(root).direct_prerequisites[id];
    }
    if (row.blocked || issue.status !== 'open') {
      if (
        !row.blocked &&
        issue.status === 'in_progress' &&
        now() - row.added_at >= SLOT_TIMEOUT
      ) {
        update(
          root,
          row,
          {
            state: 'attention',
            reasons: [{ bead_id: id, code: 'release_unconfirmed' }]
          },
          'release_unconfirmed'
        );
      }
      return;
    }
    if (hub === null) {
      lookupFailed(root, row);
      return;
    }
    if (
      !hub ||
      !matches(row, hub) ||
      hub.frozen ||
      hub.agent !== row.agent ||
      hub.original_session_id !== row.original_session_id ||
      (hub.reservation_id && hub.reservation_id !== row.reservation_id)
    ) {
      update(
        root,
        row,
        {
          state: 'attention',
          slot: false,
          reasons: [{ bead_id: id, code: 'ledger_unconfirmed' }]
        },
        'ledger_unconfirmed'
      );
      return;
    }
    if (
      !['registered', 'waiting', 'ready'].includes(hub.state) ||
      (hub.state === 'registered' && hub.reservation_id !== null)
    ) {
      if (row.reservation_id) {
        settle(
          root,
          row,
          await callPrerequisiteHub(runHub, 'status', root, row)
        );
      }
      return;
    }
    const result = await conditions(root, row, issue);
    const problem = result.reasons.find(
      (item) => !WAIT_CODES.has(item.code)
    )?.code;
    if (
      !problem &&
      result.reasons.some((item) => item.code === 'lookup_failed')
    ) {
      lookupFailed(root, row, { released: true, reasons: result.reasons });
      return;
    }
    const state = result.attention
      ? 'attention'
      : row.state === 'input' && !result.reasons.length
        ? 'input'
        : 'waiting';
    const reasons = state === 'input' ? row.reasons : result.reasons;
    if (
      !update(
        root,
        row,
        { state, released: true, reasons, slot: false, lookup_failed_at: null },
        problem
      ) ||
      result.reasons.length
    ) {
      return;
    }
    const settled = snapshot(root);
    const checked = settled.direct_prerequisites[id];
    if (!hooks.available(root, settled, checked)) {
      return;
    }
    try {
      if (await heldMeanwhile(checked, issue)) {
        await cancel(root, checked);
        return;
      }
    } catch {
      lookupFailed(root, checked, { lookup_failed_at: row.lookup_failed_at });
      return;
    }
    if (
      issue.updated_at &&
      checked.hold_checked !== issue.updated_at &&
      !update(root, checked, { hold_checked: issue.updated_at })
    ) {
      return;
    }
    const q = snapshot(root);
    const ready = q.direct_prerequisites[id];
    if (!hooks.available(root, q, ready)) {
      return;
    }
    const reservation_id = ready.reservation_id || randomUUID();
    if (
      !update(root, ready, {
        state: 'reserved',
        slot: true,
        reservation_id,
        sent_at: now()
      })
    ) {
      return;
    }
    const reserved = snapshot(root).direct_prerequisites[id];
    const prior = {
      state: ready.state,
      slot: false,
      reservation_id: ready.reservation_id
    };
    const failedRead = () =>
      lookupFailed(root, reserved, {
        ...prior,
        lookup_failed_at: row.lookup_failed_at
      });
    const listed = await bd.listDeps?.(id).catch(() => null);
    const current = await readIssue(id).catch(() => null);
    if (!current) {
      failedRead();
      return;
    }
    if (
      held(current) ||
      current.status !== 'open' ||
      !owns(current, row.agent, row.original_session_id) ||
      store.humanWaitBlocked(root, id)
    ) {
      await cancel(root, reserved);
      return;
    }
    try {
      if (await heldMeanwhile(reserved, current)) {
        await cancel(root, reserved);
        return;
      }
      if (
        !isDeepStrictEqual(
          blocks(id, current.dependencies),
          blocks(id, issue.dependencies)
        ) ||
        !isDeepStrictEqual(blocks(id, current.dependencies), blocks(id, listed))
      ) {
        update(root, reserved, prior);
        return;
      }
    } catch {
      failedRead();
      return;
    }
    const fresh = lookup(root, id);
    if (fresh === null) {
      failedRead();
      return;
    }
    const latest = snapshot(root);
    if (!isDeepStrictEqual(reserved, latest.direct_prerequisites[id])) {
      return;
    }
    if (
      !fresh ||
      fresh.frozen ||
      !matches(ready, fresh) ||
      fresh.state !== hub.state ||
      fresh.reservation_id !== hub.reservation_id ||
      !hooks.available(root, latest, reserved)
    ) {
      update(root, reserved, prior);
      return;
    }
    submitting.add(reservation_id);
    try {
      const reply = await callPrerequisiteHub(
        runHub,
        'resume',
        root,
        reserved,
        {
          reservation_id
        }
      );
      settle(root, reserved, reply);
    } finally {
      submitting.delete(reservation_id);
    }
  }

  /** @param {string} root */
  async function scan(root) {
    if (!runHub || !store.directPrerequisitesAvailable(root)) {
      return;
    }
    const rows = ledger(root);
    const latest = new Map(rows?.map((row) => [row.bead_id, row]));
    for (const [id, hub] of latest) {
      if (
        hub.state !== 'registered' ||
        hub.frozen ||
        (snapshot(root).direct_prerequisites[id]?.round ?? 0) >= hub.round
      ) {
        continue;
      }
      try {
        const issue = await readIssue(id);
        if (
          issue.status === 'open' &&
          !held(issue) &&
          owns(issue, hub.agent, hub.original_session_id)
        ) {
          const result = await register(root, registration(hub), hub, true);
          if (result === 'conflict' || result === 'refused') {
            await retireMissing(root, hub, true);
          }
        } else if (
          held(issue) ||
          !owns(issue, hub.agent, hub.original_session_id)
        ) {
          await retireMissing(root, hub, false);
        }
      } catch {
        // An unreadable registration is never repaired through ordinary placement.
      }
    }
    for (const row of Object.values(snapshot(root).direct_prerequisites)) {
      try {
        await inspect(root, row);
      } catch {
        if (
          ['claiming', 'delivered', 'reserved', 'unknown'].includes(row.state)
        ) {
          yieldExpiredSlot(root, row);
        }
        if (
          ['waiting', 'input', 'attention'].includes(row.state) &&
          !row.frozen &&
          !row.blocked
        ) {
          lookupFailed(root, row);
        }
      }
    }
  }

  /** @type {Map<string,{again:boolean,job:Promise<void>}>} */
  const checking = new Map();
  /** @param {string} root */
  function checkDirectPrerequisites(root) {
    if (!runHub) {
      return Promise.resolve();
    }
    const running = checking.get(root);
    if (running) {
      if (!store.directPrerequisitesAvailable(root)) {
        return Promise.resolve();
      }
      running.again = true;
      // A hub call may still be restoring a window. Propagate a withdrawal
      // while that call is waiting so the hub can fence its final input.
      const withdrawn = Object.values(
        snapshot(root).direct_prerequisites
      ).filter((row) => row.hub_cancel_pending);
      if (withdrawn.length) {
        return Promise.all([
          running.job,
          ...withdrawn.map((row) => propagate(root, row))
        ]).then(() => {});
      }
      return running.job;
    }
    const pass = { again: false, job: Promise.resolve() };
    checking.set(root, pass);
    pass.job = Promise.resolve()
      .then(async () => {
        do {
          pass.again = false;
          await scan(root);
        } while (pass.again);
      })
      .finally(() => checking.delete(root));
    return pass.job;
  }
  return { directPrerequisite, checkDirectPrerequisites };
}
