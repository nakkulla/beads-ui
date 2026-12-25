/**
 * The server-global record of Discord channel notices (UI-r7q6 "두 번 보내지
 * 않는 기준").
 *
 * Every event has one name. The name is on disk BEFORE its post leaves the
 * process, so a restart, a racing caller or a lost answer never posts it again;
 * a name that cannot be saved is not posted at all. One file serves every
 * workspace: the Worker and the direct-session scan can see the same PR or
 * commit, and the same name is what makes them one event.
 *
 * Exactly one instance may own a file. Two caches over one file would each
 * overwrite what the other just recorded.
 */
import { createHash, randomBytes } from 'node:crypto';
import node_fs from 'node:fs';
import path from 'node:path';
import { debug } from '../logging.js';
import { parsePrUrlStrict } from './foreign-target.js';
import { channelNoticesFilePath } from './state-paths.js';

/** @import {MessageRef} from './discord-progress.js' */

const default_log = debug('worker:channel-notices');

/** How long a name stays after it was last in use. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** A failed edit is tried again this often, this many more times. */
const EDIT_RETRY_MS = 60 * 1000;
const EDIT_RETRIES = 2;

/**
 * `seen` was recorded without a post. `sending` reached the disk before its
 * post; one found at load means the process died with the outcome unknown.
 * `sent` left the process: the bot confirmed it, or the notification command
 * took it over. `unknown` got no usable answer and is never sent again.
 *
 * @typedef {'seen'|'sending'|'sent'|'unknown'} NoticeState
 */
/**
 * @typedef {Object} ChannelNotice
 * @property {NoticeState} state
 * @property {number} at - When the name was last written; retention counts
 * from here.
 * @property {MessageRef} [message] - The posted message, when the transport
 * named it. Only such a post can be edited.
 * @property {string} [used_by] - The list still using this name
 * ({@link createChannelNotices} `retain`); it is never cleaned up meanwhile.
 * @property {any} [data] - What a caller keeps here with `keep`; never posted.
 * @property {{ digest: string, tries: number, at: number }} [edit] - The edit
 * nobody confirmed yet: which text, how often it was tried and when last.
 */
/** @typedef {ReturnType<typeof createChannelNotices>} ChannelNotices */

/**
 * The names of the events both the Worker and the direct-session scan can
 * observe, plus the Worker's own attempt events. Shared so the two producers
 * cannot spell one event two ways.
 */
export const noticeName = {
  /** @param {string} attempt_id */
  started: (attempt_id) => `started:${attempt_id}`,
  /**
   * @param {string} pr_url
   * @param {boolean} [decision_wait] - The PR newly waits for a merge decision
   * (UI-yvny), the one case the same PR is announced again.
   */
  prSubmitted: (pr_url, decision_wait = false) =>
    `pr_submitted:${prKey(pr_url)}${decision_wait ? ':merge_decision' : ''}`,
  /** @param {string} pr_url */
  merged: (pr_url) => `merged:${prKey(pr_url)}`,
  /** @param {string} sha */
  landed: (sha) => `landed:${sha.trim().toLowerCase()}`,
  /** @param {string} attempt_id */
  closedUnchanged: (attempt_id) => `closed_unchanged:${attempt_id}`,
  /**
   * No event: its `at` is when a workspace's direct-session scan began. It
   * lives beside the names it guards, so losing the record also restarts the
   * scan instead of announcing everything again.
   *
   * @param {string} workspace
   */
  directScanStart: (workspace) => `direct_scan_start:${workspace}`,
  /**
   * @param {{ bead_id: string, attempt_id: string, kind: string, reason: string|null }} failure
   * `attempt_id` is the issue's last attempt, or what stands in for one when
   * the failure has none (a PR, a manual operation).
   */
  failed: ({ bead_id, attempt_id, kind, reason }) =>
    `failed:${JSON.stringify([bead_id, attempt_id, kind, reason])}`
};

/**
 * One spelling per PR: GitHub ignores the case of owner and repository.
 *
 * @param {string} pr_url
 */
function prKey(pr_url) {
  const parsed = parsePrUrlStrict(pr_url);
  return parsed
    ? `${parsed.slug.toLowerCase()}#${parsed.number}`
    : pr_url.trim();
}

/**
 * @param {unknown} value
 * @returns {Record<string, ChannelNotice>|null} Null for a file that is not a
 * whole record: a partly read one would post again what it dropped.
 */
function normalizeNotices(value) {
  const file = /** @type {any} */ (value);
  if (
    file?.version !== 1 ||
    !file.notices ||
    typeof file.notices !== 'object' ||
    Array.isArray(file.notices)
  ) {
    return null;
  }
  /** @type {Record<string, ChannelNotice>} */
  const notices = {};
  for (const [name, row] of Object.entries(file.notices)) {
    if (
      !['seen', 'sending', 'sent', 'unknown'].includes(row?.state) ||
      !Number.isSafeInteger(row.at)
    ) {
      return null;
    }
    notices[name] = {
      ...row,
      state: row.state === 'sending' ? 'unknown' : row.state
    };
  }
  return notices;
}

/**
 * The names a damaged file still shows. Whether each one left is unknown, and an
 * unknown post is never sent again. A scan start is left out: without it the
 * scan records every open PR again instead of announcing the names that are lost.
 *
 * @param {string} body
 * @param {number} at
 * @returns {Record<string, ChannelNotice>}
 */
function salvageNames(body, at) {
  /** @type {Record<string, ChannelNotice>} */
  const notices = {};
  for (const [, quoted] of body.matchAll(
    /("(?:[^"\\]|\\.)+"):\{"state":"(?:seen|sending|sent|unknown)"/g
  )) {
    try {
      const name = JSON.parse(quoted);
      if (!name.startsWith(noticeName.directScanStart(''))) {
        notices[name] = { state: 'unknown', at };
      }
    } catch {
      // The damage reaches into this name.
    }
  }
  return notices;
}

/**
 * @param {{
 *   filePath?: () => string,
 *   fs?: Pick<typeof node_fs, 'readFileSync'|'writeFileSync'|'renameSync'|'mkdirSync'|'rmSync'>,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
 *   log?: (...args: any[]) => void
 * }} [options]
 */
export function createChannelNotices(options = {}) {
  const {
    filePath = channelNoticesFilePath,
    fs = node_fs,
    now = Date.now,
    setTimer = setTimeout,
    log = default_log
  } = options;
  /** @type {Record<string, ChannelNotice>|null} */
  let cache = null;
  /**
   * The file `cache` came from. Set once: a record read from one place must
   * never be written over another, even when the state home changes under it.
   *
   * @type {string|null}
   */
  let opened = null;
  /** @type {Map<string, Promise<unknown>>} */
  const chains = new Map();
  /** @type {Map<string, object>} */
  const newest_edit = new Map();
  /** The names each list declared last, for one recorded only afterwards. */
  /** @type {Map<string, Set<string>>} */
  const lists = new Map();

  /**
   * An unreadable file throws, so the caller posts nothing: what was already
   * sent is unknown. A readable but damaged one can never be read again, so it
   * is set aside, and the names it still shows are kept.
   */
  function load() {
    if (cache) {
      return cache;
    }
    opened ??= filePath();
    const file = opened;
    /** @type {string} */
    let body;
    try {
      body = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') {
        throw err;
      }
      cache = {};
      return cache;
    }
    /** @type {Record<string, ChannelNotice>|null} */
    let notices = null;
    try {
      notices = normalizeNotices(JSON.parse(body));
    } catch {
      notices = null;
    }
    if (!notices) {
      fs.renameSync(file, `${file}.corrupt-${now()}`);
      log('damaged record set aside: %s', file);
    }
    cache = notices ?? salvageNames(body, now());
    return cache;
  }

  /**
   * Replace the file, then the cache. A failed write throws and leaves both at
   * the prior record.
   *
   * @param {Record<string, ChannelNotice>} next
   */
  function save(next) {
    const cutoff = now() - RETENTION_MS;
    const kept = Object.fromEntries(
      Object.entries(next).filter(
        ([, row]) => row.used_by !== undefined || row.at >= cutoff
      )
    );
    const file = /** @type {string} */ (opened);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(8).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, notices: kept }), {
        flag: 'wx',
        mode: 0o600,
        flush: true
      });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    cache = kept;
  }

  /**
   * @param {string} name
   * @param {Partial<ChannelNotice>} patch - With the state of a new name.
   */
  function put(name, patch) {
    const notices = load();
    const used_by =
      notices[name]?.used_by ??
      [...lists].find(([, names]) => names.has(name))?.[0];
    save({
      ...notices,
      [name]: {
        ...notices[name],
        ...patch,
        ...(used_by === undefined ? {} : { used_by }),
        at: now()
      }
    });
  }

  /**
   * Run the work of one name one at a time, in call order.
   *
   * @template T
   * @param {string} name
   * @param {() => Promise<T>|T} task
   * @returns {Promise<T>}
   */
  function serial(name, task) {
    const run = (chains.get(name) ?? Promise.resolve()).then(task);
    const settled = run.catch(() => {});
    chains.set(name, settled);
    void settled.then(() => {
      if (chains.get(name) === settled) {
        chains.delete(name);
      }
    });
    return run;
  }

  /**
   * @param {string} name
   * @returns {ChannelNotice|null}
   */
  function get(name) {
    try {
      const row = load()[name];
      return row ? { ...row } : null;
    } catch (err) {
      log('record unreadable: %o', err);
      return null;
    }
  }

  /**
   * Record an event that must never be posted: it happened while notifications
   * were off, or was already there when they were turned on.
   *
   * @param {string} name
   * @returns {boolean} Whether the name is on record now.
   */
  function see(name) {
    try {
      if (!load()[name]) {
        put(name, { state: 'seen' });
      }
      return true;
    } catch (err) {
      log('seen event not recorded: %o', err);
      return false;
    }
  }

  /**
   * Keep a caller's own data in this file, so that it is saved with the names it
   * decides about. The name it is kept under is never posted.
   *
   * @param {string} name
   * @param {any} data - Plain JSON. The record holds the value itself, so the
   * caller must not change it afterwards.
   * @returns {boolean} Whether the data is on record now.
   */
  function keep(name, data) {
    try {
      put(name, { state: 'seen', data });
      return true;
    } catch (err) {
      log('data not recorded: %o', err);
      return false;
    }
  }

  /**
   * Drop a name from the record.
   *
   * @param {string} name
   * @returns {boolean} Whether the name is off the record now.
   */
  function forget(name) {
    try {
      const { [name]: dropped, ...rest } = load();
      if (dropped) {
        save(rest);
      }
      return true;
    } catch (err) {
      log('name not dropped: %o', err);
      return false;
    }
  }

  /**
   * Post one event once. `deliver` returns the posted message, `true` when the
   * post left without one, or a falsy value when the outcome is unknown. Never
   * throws.
   *
   * @param {string} name
   * @param {() => Promise<MessageRef|boolean|null>} deliver
   * @returns {Promise<boolean>} Whether THIS call posted.
   */
  function once(name, deliver) {
    return serial(name, async () => {
      try {
        if (load()[name]) {
          return false;
        }
        put(name, { state: 'sending' });
      } catch (err) {
        log('notice not sent, its record failed: %o', err);
        return false;
      }
      /** @type {MessageRef|boolean|null} */
      let result = null;
      try {
        result = await deliver();
      } catch {
        // A transport error can carry credentials. Keep only the outcome.
      }
      if (!result) {
        log('notice outcome unknown, not resent: %s', name);
      }
      try {
        put(name, {
          state: result ? 'sent' : 'unknown',
          ...(result && typeof result === 'object' ? { message: result } : {})
        });
      } catch (err) {
        log('notice outcome not recorded: %o', err);
      }
      return !!result;
    });
  }

  /**
   * Rewrite the whole post saved under a name. A failed edit is tried again
   * twice, a minute apart, unless a newer edit of the same name takes over —
   * that one carries the full content too. The wait between tries does not
   * hold the name. The tries of one content are on record, so a restart uses
   * only what is left of them. Never throws.
   *
   * @param {string} name
   * @param {string} content
   * @param {(content: string, message: MessageRef) => Promise<MessageRef|null>} edit
   * @returns {Promise<boolean>} False when there is no message to edit, every
   * try failed, or a newer edit replaced this one.
   */
  async function revise(name, content, edit) {
    const turn = {};
    newest_edit.set(name, turn);
    const digest = createHash('sha256').update(content).digest('hex');
    /** @param {ChannelNotice|null} row */
    const triedOf = (row) =>
      row?.edit?.digest === digest ? row.edit : { digest, tries: 0, at: 0 };

    /** @returns {Promise<'edited'|'failed'|'spent'|'dropped'>} */
    async function attempt() {
      const row = get(name);
      if (newest_edit.get(name) !== turn || !row?.message) {
        return 'dropped';
      }
      const tried = triedOf(row);
      if (tried.tries > EDIT_RETRIES) {
        return 'spent';
      }
      try {
        put(name, { edit: { digest, tries: tried.tries + 1, at: now() } });
      } catch (err) {
        log('notice not edited, its record failed: %o', err);
        return 'spent';
      }
      try {
        if (!(await edit(content, row.message))) {
          return 'failed';
        }
      } catch {
        return 'failed';
      }
      try {
        put(name, { state: 'sent', edit: undefined });
      } catch (err) {
        log('edited notice not recorded: %o', err);
      }
      return 'edited';
    }

    /** @type {Awaited<ReturnType<typeof attempt>>} */
    let outcome = 'failed';
    while (outcome === 'failed') {
      const { tries, at } = triedOf(get(name));
      const wait =
        tries > 0 && tries <= EDIT_RETRIES ? at + EDIT_RETRY_MS - now() : 0;
      if (wait > 0) {
        await new Promise((resolve) => {
          setTimer(() => resolve(undefined), wait).unref?.();
        });
      }
      outcome = await serial(name, attempt);
    }
    if (newest_edit.get(name) === turn) {
      newest_edit.delete(name);
    }
    if (outcome === 'spent') {
      log('notice edit gave up: %s', name);
    }
    return outcome === 'edited';
  }

  /**
   * Declare every name one list still uses — the open PRs of a workspace, the
   * waiting provider groups. Listed names are kept however old they are; one
   * that left its list starts its thirty days now. A name not recorded yet is
   * marked once it is, and the file is written only on a change.
   *
   * @param {string} list
   * @param {Iterable<string>} names
   * @returns {boolean} Whether the record holds this declaration.
   */
  function retain(list, names) {
    try {
      const listed = new Set(names);
      lists.set(list, listed);
      const next = { ...load() };
      let changed = false;
      for (const [name, row] of Object.entries(next)) {
        if (listed.has(name) && row.used_by !== list) {
          next[name] = { ...row, used_by: list };
          changed = true;
        } else if (!listed.has(name) && row.used_by === list) {
          next[name] = { ...row, at: now() };
          delete next[name].used_by;
          changed = true;
        }
      }
      if (changed) {
        save(next);
      }
      return true;
    } catch (err) {
      log('names in use not recorded: %o', err);
      return false;
    }
  }

  return { get, see, keep, forget, once, revise, retain, serial };
}
