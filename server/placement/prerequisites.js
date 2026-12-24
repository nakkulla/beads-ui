/**
 * Who waits for whom outside this workspace's own serial lanes (UI-ua50).
 *
 * `bead_blocked_by` lists direct prerequisites, because that is what a card
 * draws. An order needs the whole chain: a prerequisite recorded in another
 * repository, or on a bead that stands in no lane, still decides which of two
 * queued beads goes first. The walk follows confirmed unfinished `blocks`
 * edges and, for a bead of another repository, the beads ahead of it in that
 * repository's serial lane. This workspace's lanes are left out, because the
 * caller is judging a change to them.
 *
 * A closed bead ends its branch. A bead whose owner or record cannot be read
 * stays a prerequisite with nothing known behind it: a failed read neither
 * finishes work nor closes a cycle. Each bead is visited once.
 *
 * @import { Wait } from '../../app/utils/placement/lane-order.js'
 */
import { debug } from '../logging.js';
import {
  cachedIssuePrefixFor,
  foreignFactsReader,
  foreignOwnerRoot,
  prefixOfBeadId,
  queryOpenBlockers
} from '../worker/foreign-blocker-status.js';
import { serialSeats } from '../worker/queue-store.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { peekWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';

const log = debug('placement:prerequisites');

/** Read steps one write may spend on following its chains. */
const MAX_STEPS = 100;

/**
 * @typedef {{ closed: boolean, ahead: string[] }} Facts
 */

/** @type {Facts} */
const UNKNOWN = { closed: false, ahead: [] };

/**
 * @param {string} workspace
 * @returns {{ add: (ids: string[]) => void, has: (id: string) => boolean }}
 * `add` takes beads known to belong to `workspace`.
 */
function ownPrefixes(workspace) {
  /** @type {Set<string>} */
  const prefixes = new Set();
  const own_prefix = cachedIssuePrefixFor(workspace);
  if (own_prefix !== null) {
    prefixes.add(own_prefix);
  }
  return {
    add: (ids) => ids.forEach((id) => prefixes.add(prefixOfBeadId(id))),
    has: (id) => prefixes.has(prefixOfBeadId(id))
  };
}

/**
 * The beads ahead of one in its own repository's serial lane.
 *
 * @returns {(root: string, id: string) => string[]}
 */
function laneReader() {
  /** @type {Map<string, Array<{ holders: string[], rows: string[] }>>} */
  const lanes_by_root = new Map();
  return (root, id) => {
    let lanes = lanes_by_root.get(root);
    if (!lanes) {
      try {
        lanes = Object.values(
          serialSeats(getWorkerRuntime().queueStore.snapshot(root))
        );
      } catch (err) {
        log('queue unreadable while ordering %s: %o', id, err);
        lanes = [];
      }
      lanes_by_root.set(root, lanes);
    }
    const lane = lanes.find(({ rows }) => rows.includes(id));
    return lane && !lane.holders.includes(id)
      ? [...lane.holders, ...lane.rows.slice(0, lane.rows.indexOf(id))]
      : [];
  };
}

/**
 * @param {string[]} ids
 * @param {(id: string) => Facts} factsOf
 * @returns {Wait[]}
 */
function walk(ids, factsOf) {
  /** @type {Wait[]} */
  const waits = [];
  /** @type {Set<string>} */
  const closed = new Set();
  const pending = new Set(ids);
  // A Set iterates over what is added during the loop, each id once.
  for (const blockee of pending) {
    const facts = factsOf(blockee);
    if (facts.closed) {
      closed.add(blockee);
      continue;
    }
    for (const blocker of facts.ahead) {
      waits.push({ blocker, blockee });
      pending.add(blocker);
    }
  }
  return waits.filter(({ blocker }) => !closed.has(blocker));
}

/**
 * The waits behind `blocked_by`, from caches only. A cold foreign bead starts
 * one background read, and its answer re-pushes this workspace's snapshot.
 *
 * @param {string} workspace
 * @param {Record<string, string[]>} blocked_by - Unfinished direct
 * prerequisites of this workspace's beads.
 * @returns {Wait[]}
 */
export function cachedWaits(workspace, blocked_by) {
  const ids = Object.keys(blocked_by);
  const own = ownPrefixes(workspace);
  own.add(ids);
  const laneAhead = laneReader();
  const factsOf = foreignFactsReader(workspace);
  const snapshot = peekWorkspaceSnapshot(workspace);
  return walk(ids, (id) => {
    if (Object.hasOwn(blocked_by, id)) {
      return { closed: false, ahead: blocked_by[id] };
    }
    if (own.has(id)) {
      const row = snapshot?.id_index.get(id);
      return row
        ? {
            closed: row.status === 'closed',
            ahead: snapshot?.blocks_out.get(id) || []
          }
        : UNKNOWN;
    }
    const { owner_root, status, blockers } = factsOf(id);
    return owner_root === null || status === null
      ? UNKNOWN
      : {
          closed: status === 'closed',
          ahead: [...(blockers || []), ...laneAhead(owner_root, id)]
        };
  });
}

/**
 * What one repository answered about a bead. `root` is null when no registered
 * repository owns it or the owner gave no answer, and then nothing behind the
 * bead counts, its lane included.
 *
 * @typedef {{ closed: boolean, blockers: string[], root: string|null }} Reading
 */

/**
 * Reads chains from their owning repositories, one `bd list` per repository
 * and step, and follows what was read through the lanes as they stand at that
 * moment. No cache is read or filled.
 *
 * @param {string} workspace
 */
function chainReader(workspace) {
  const own = ownPrefixes(workspace);
  /** @type {Map<string, Promise<string|null>>} */
  const owners = new Map();
  /** @type {Map<string, Reading>} */
  const readings = new Map();
  let steps = 0;

  /** @param {string} id */
  function ownerOf(id) {
    const prefix = prefixOfBeadId(id);
    let owner = owners.get(prefix);
    if (!owner) {
      owner = foreignOwnerRoot(id, workspace);
      owners.set(prefix, owner);
    }
    return owner;
  }

  /**
   * @param {string[]} ids - Beads of this workspace.
   * @returns {{ waits: Wait[], unread: string[] }}
   */
  function follow(ids) {
    own.add(ids);
    const laneAhead = laneReader();
    /** @type {string[]} */
    const unread = [];
    const waits = walk(ids, (id) => {
      const reading = readings.get(id);
      if (!reading) {
        unread.push(id);
        return UNKNOWN;
      }
      const { closed, blockers, root } = reading;
      return {
        closed,
        ahead:
          root === null || root === workspace
            ? blockers
            : [...blockers, ...laneAhead(root, id)]
      };
    });
    return { waits, unread };
  }

  /** @param {string[]} ids */
  async function read(ids) {
    /** @type {Map<string, string[]>} */
    const ids_by_root = new Map();
    for (const id of ids) {
      const root = own.has(id) ? workspace : await ownerOf(id);
      readings.set(id, { closed: false, blockers: [], root: null });
      if (root !== null) {
        ids_by_root.set(root, [...(ids_by_root.get(root) || []), id]);
      }
    }
    await Promise.all(
      [...ids_by_root].map(async ([root, group]) => {
        for (const [id, answer] of await queryOpenBlockers(group, root)) {
          readings.set(id, { ...answer, root });
        }
      })
    );
  }

  return {
    follow,
    /**
     * Read until the chains of `idsNow()` hold no unread bead.
     *
     * @param {() => string[]} idsNow
     * @returns {Promise<boolean>} False once the read steps are spent.
     */
    async readAll(idsNow) {
      for (;;) {
        const { unread } = follow(idsNow());
        if (unread.length === 0) {
          return true;
        }
        if (steps >= MAX_STEPS) {
          return false;
        }
        steps += 1;
        await read(unread);
      }
    }
  };
}

/**
 * The waits behind `ids`, read from every owning repository now.
 *
 * @param {string} workspace
 * @param {string[]} ids - Beads of this workspace.
 * @returns {Promise<Wait[]>}
 */
export async function readWaits(workspace, ids) {
  const reader = chainReader(workspace);
  await reader.readAll(() => ids);
  return reader.follow(ids).waits;
}

/**
 * What a queue write is judged on (UI-ua50). A seat outside the serial lanes
 * makes nobody wait, so it needs no read.
 *
 * `now` follows every repository's lanes as they stand at the call, so take it
 * in the same turn as the write. It answers null while a bead nobody read is
 * part of a chain: `read` it and ask again, in the caller, because awaiting a
 * helper would open the same gap. When `read` answers false its steps are
 * spent, and the write must not go through.
 *
 * @param {string} workspace
 * @param {string[]} incoming - Beads the write seats or moves.
 * @param {string|null|undefined} lane - The named lane, or nothing while the
 * server picks.
 * @returns {{ now: () => Wait[]|null, read: () => Promise<boolean> }}
 */
export function writePrerequisites(workspace, incoming, lane) {
  if (typeof lane === 'string' && !/^s[1-5]$/.test(lane)) {
    return { now: () => [], read: async () => true };
  }
  const reader = chainReader(workspace);
  const idsNow = () => {
    const seated = Object.values(
      serialSeats(getWorkerRuntime().queueStore.snapshot(workspace))
    ).flatMap(({ holders, rows }) => [...holders, ...rows]);
    const ids = [...new Set([...seated, ...incoming])];
    // One bead alone has nobody to wait on each other with.
    return ids.length < 2 ? [] : ids;
  };
  return {
    now: () => {
      const { waits, unread } = reader.follow(idsNow());
      return unread.length === 0 ? waits : null;
    },
    read: () => reader.readAll(idsNow)
  };
}
