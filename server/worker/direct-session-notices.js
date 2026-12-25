/**
 * Announces the PRs, merges and landings of sessions outside the Worker
 * (UI-r7q6 "직접 세션의 PR 제출·머지·착지").
 *
 * Such a session leaves no Worker record, so its delivery is read off the bead
 * scan the poller already makes. A closed bead costs a local git lookup or one
 * GitHub read on top of that; an open PR costs nothing.
 *
 * Every post goes through the Worker's own notifier under the Worker's own
 * event names. The name decides that one PR or commit is announced once,
 * whichever side sees it first, so a wrong guess about the owner costs at most
 * the wording.
 */
import {
  isWithdrawnAttempt,
  latestImplementationAttempts
} from '../../app/utils/active-attempts.js';
import { debug } from '../logging.js';
import { noticeName } from './channel-notices.js';
import {
  judgeForeignPinShape,
  parsePrUrlStrict,
  resolveForeignRemote
} from './foreign-target.js';
import { isImplementationSource } from './implementation-attempt.js';
import { parseSessionRef } from './session-ref.js';
import { readDeclaredBase } from './target-base.js';

/** @import {DeliveryScanRow} from './bd-metadata.js' */

const default_log = debug('worker:direct-session');

/** A close older than this is history, announced or not. */
const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When a close with no evidence is looked at again: after five minutes, then
 * every hour, and once more just before it turns into history. The
 * remote-tracking ref is only as new as the last push or fetch of this checkout,
 * so a look can come too early. Each costs a handful of local git calls.
 */
const FIRST_RECHECK_MS = 5 * 60 * 1000;
const RECHECK_MS = 60 * 60 * 1000;
const LAST_LOOK_MS = WINDOW_MS - 5 * 60 * 1000;

const GIT_TIMEOUT_MS = 30 * 1000;

/**
 * Closed on purpose without a delivery of its own: the two prefixes of the
 * workflow contract, and the ways a close line says that the issue was dropped
 * or went into another one. A delivery can name such a word as what it changed
 * ("폐기 차단 수정"), so inside a line only a verdict counts ("UI-1로 통합").
 */
const CLOSED_UNDELIVERED =
  /^\s*(?:(?:refuted|no-delta|superseded|won't-do):|absorbed by |폐기|취소|철회|통합|불필요|대체됨)|(?:으로|로|에)\s?(?:폐기|취소|통합|흡수|대체|합침)(?=[\s:되.,—]|$)|\S+와 중복 종료/;

/**
 * @typedef {'settled'|'absent'|'later'} Outcome - `absent` is a confirmed lack
 * of evidence; `later` could not be decided and is judged again on the next
 * scan.
 */

/**
 * A Worker run that builds the issue. Reviews, conflict resolutions and
 * verification repairs also run on a PR a session owns.
 *
 * @param {any} attempt
 */
function isBuild(attempt) {
  return isImplementationSource(attempt) && !attempt.conflict_resolution;
}

/**
 * Whether the Worker is still building this issue. Only the last attempt can be
 * paused for real: an earlier `paused` record was already resumed as a new one.
 *
 * @param {string} bead_id
 * @param {any[]} builds
 */
function isBuilding(bead_id, builds) {
  const last = latestImplementationAttempts(builds).get(bead_id);
  return (
    builds.some(({ status }) => status === 'pending' || status === 'running') ||
    (last?.status === 'paused' && !isWithdrawnAttempt(last))
  );
}

/**
 * Whether a commit title names this issue in parentheses, alone or in a list.
 *
 * @param {string} title
 * @param {string} bead_id
 */
function namesIssue(title, bead_id) {
  return [...title.matchAll(/\(([^()]*)\)/g)].some(([, inside]) =>
    inside.split(',').some((id) => id.trim() === bead_id)
  );
}

/**
 * @param {{
 *   workspace: string,
 *   repo: string,
 *   store: Pick<ReturnType<typeof import('./queue-store.js').createQueueStore>, 'snapshot'|'readAttemptsForBead'>,
 *   notices: Pick<import('./channel-notices.js').ChannelNotices, 'get'|'see'|'forget'|'retain'>,
 *   notify: Pick<ReturnType<typeof import('./notify.js').createNotifier>, 'enabled'|'prWaitEntered'|'mergeCompleted'|'quickfixLanded'>,
 *   gh: { forSlug: (slug: string) => { prDetail: (repo_dir: string, number: number) => Promise<{ state: string, data?: any }> } },
 *   gitRun: import('./foreign-target.js').GitRun,
 *   mergeInFlight: (bead_id: string) => boolean,
 *   now?: () => number,
 *   log?: (...args: any[]) => void
 * }} deps
 * `notices` is the record `notify` posts under. `mergeInFlight` says the Worker
 * is merging or cleaning up this issue right now and will announce it itself.
 */
export function createDirectSessionNotices(deps) {
  const { workspace, repo, store, notices, notify } = deps;
  const now = deps.now || Date.now;
  const log = deps.log || default_log;
  const start_name = noticeName.directScanStart(workspace);
  /**
   * What is already known about each recently closed issue. Memory only: the
   * notice names keep a restart from posting twice.
   *
   * @type {Map<string, { closed_at: number, looks: number, next_at: number, settled: boolean }>}
   */
  const closes = new Map();
  /** @type {DeliveryScanRow[]|null} */
  let waiting = null;
  /** @type {Promise<void>|null} */
  let running = null;

  /** @type {import('./foreign-target.js').GitRun} */
  const git = (args, options) =>
    deps.gitRun(args, { ...options, timeout_ms: GIT_TIMEOUT_MS });

  /**
   * Who announces this issue. `busy` while the Worker still has it in hand.
   *
   * @param {DeliveryScanRow} row
   * @returns {'session'|'worker'|'busy'}
   */
  function ownerOf({ bead_id, metadata }) {
    // Strict: a dropped attempt record would make Worker work look like a
    // session's.
    const builds = store
      .readAttemptsForBead(workspace, bead_id, true)
      .filter(isBuild);
    if (deps.mergeInFlight(bead_id) || isBuilding(bead_id, builds)) {
      return 'busy';
    }
    const last = latestImplementationAttempts(builds).get(bead_id);
    if (last && !isWithdrawnAttempt(last) && !metadata.session_ref?.trim()) {
      return 'worker';
    }
    return store
      .snapshot(workspace)
      .pr_wait.some((entry) => entry.bead_id === bead_id)
      ? 'busy'
      : 'session';
  }

  /** @param {DeliveryScanRow} row */
  function pushOf({ bead_id, title, metadata, followups }) {
    const provider = parseSessionRef(metadata.session_ref).at(-1)?.provider;
    return {
      bead_id,
      title,
      repo,
      direct_session: { provider: provider ?? null, followups }
    };
  }

  /**
   * The base branch an issue lands on, as this checkout last saw it. Nothing
   * is fetched.
   *
   * @param {Record<string, string>} metadata
   * @returns {Promise<{ cwd: string, ref: string }>}
   */
  async function baseOf(metadata) {
    const pins = judgeForeignPinShape(metadata);
    if (!pins.ok) {
      throw new Error(pins.reason);
    }
    if (pins.foreign) {
      const bound = await resolveForeignRemote(pins.foreign, git, {
        match: 'repository'
      });
      if (!bound.ok) {
        throw new Error(bound.reason);
      }
      return {
        cwd: pins.foreign.path,
        ref: `refs/remotes/${bound.remote}/${pins.foreign.base}`
      };
    }
    const base = readDeclaredBase(repo);
    if (base === null) {
      throw new Error('base_declaration_unreadable');
    }
    // The same choice `resolveTargetBase` makes after its fetch: the branch's
    // upstream, else the only remote, else the local branch.
    const local = `refs/heads/${base}`;
    const listed = await git(
      [
        'for-each-ref',
        '--format=%(refname) %(upstream)',
        local,
        `refs/remotes/*/${base}`
      ],
      { cwd: repo }
    );
    const refs = listed.stdout.split('\n').filter(Boolean);
    const upstream = refs
      .find((line) => line.startsWith(`${local} `))
      ?.split(' ')[1];
    const remotes = refs.filter((line) => !line.startsWith(`${local} `));
    if (listed.code !== 0 || (!upstream && remotes.length > 1)) {
      throw new Error('base_ref_unresolved');
    }
    return { cwd: repo, ref: upstream || remotes[0]?.trim() || local };
  }

  /**
   * The commit that landed an issue, or null when the base branch holds none.
   * The commit titles come first: a receipt can still name the commit a
   * takeover started from. Of several titles the newest one before the close
   * counts, so a later commit for the same issue never becomes a second
   * landing.
   *
   * @param {DeliveryScanRow} row
   * @returns {Promise<string|null>}
   */
  async function landedCommit({ bead_id, created_at, closed_at, metadata }) {
    const { cwd, ref } = await baseOf(metadata);
    const listed = await git(
      [
        'log',
        ref,
        `--since=${new Date(created_at ?? 0).toISOString()}`,
        '--fixed-strings',
        `--grep=${bead_id}`,
        '--format=%H %ct %s'
      ],
      { cwd }
    );
    if (listed.code !== 0) {
      throw new Error('base_log_unreadable');
    }
    const titled = listed.stdout
      .split('\n')
      .map((line) => /^(\S+) (\d+) (.*)$/.exec(line) ?? [])
      .filter(([, , , title]) => title && namesIssue(title, bead_id));
    const landed =
      titled.find(([, , at]) => Number(at) * 1000 <= Number(closed_at)) ??
      titled.at(-1);
    if (landed) {
      return landed[1];
    }
    // The last unit of the receipt is the newest commit, and the review is of
    // what was then landed.
    const receipts = `${metadata.impl_review ?? ''} ${metadata.exec_receipt ?? ''}`;
    for (const sha of (receipts.match(/\b[0-9a-f]{40}\b/gi) ?? []).reverse()) {
      const held = await git(['merge-base', '--is-ancestor', sha, ref], {
        cwd
      });
      if (held.code === 0) {
        return sha;
      }
      // 128 is a commit this checkout does not hold, so its base does not
      // either: the ref itself was just read.
      if (held.code !== 1 && held.code !== 128) {
        throw new Error('receipt_commit_unreadable');
      }
    }
    return null;
  }

  /**
   * Announce what one closed issue delivered.
   *
   * @param {DeliveryScanRow} row
   * @returns {Promise<Outcome>}
   */
  async function announceClosed(row) {
    const { pr_url, route } = row.metadata;
    const merged = pr_url ? noticeName.merged(pr_url) : null;
    if (
      CLOSED_UNDELIVERED.test(row.close_reason ?? '') ||
      (merged ? notices.get(merged) : route !== 'quick_fix')
    ) {
      return 'settled';
    }
    const owner = ownerOf(row);
    if (owner !== 'session') {
      return owner === 'worker' ? 'settled' : 'later';
    }
    if (merged) {
      const pr = parsePrUrlStrict(pr_url);
      if (!pr) {
        return 'absent';
      }
      const read = await deps.gh.forSlug(pr.slug).prDetail(repo, pr.number);
      if (read.state !== 'ok') {
        return 'later';
      }
      if (read.data.state === 'CLOSED') {
        notices.see(merged);
      } else if (read.data.state === 'MERGED') {
        await notify.mergeCompleted({ ...pushOf(row), pr_url });
      } else {
        return 'absent';
      }
      return notices.get(merged) ? 'settled' : 'later';
    }
    const head_sha = await landedCommit(row);
    if (head_sha === null) {
      return 'absent';
    }
    await notify.quickfixLanded({ ...pushOf(row), head_sha });
    return notices.get(noticeName.landed(head_sha)) ? 'settled' : 'later';
  }

  /**
   * @param {DeliveryScanRow[]} open
   */
  async function announceSubmitted(open) {
    for (const row of open) {
      const { pr_url } = row.metadata;
      if (
        row.status !== 'resolved' ||
        notices.get(noticeName.prSubmitted(pr_url)) ||
        notices.get(noticeName.merged(pr_url))
      ) {
        continue;
      }
      try {
        if (ownerOf(row) === 'session') {
          await notify.prWaitEntered({ ...pushOf(row), pr_url });
        }
      } catch (err) {
        log('submitted PR of %s not judged: %o', row.bead_id, err);
      }
    }
  }

  /**
   * @param {DeliveryScanRow[]} rows
   * @param {number} since
   */
  async function announceCloses(rows, since) {
    const oldest = Math.max(since, now() - WINDOW_MS);
    const recent = rows
      .filter(
        (row) => row.status === 'closed' && Number(row.closed_at) > oldest
      )
      .sort((a, b) => Number(a.closed_at) - Number(b.closed_at));
    const closed_at = new Map(
      recent.map((row) => [row.bead_id, row.closed_at])
    );
    for (const [bead_id, known] of closes) {
      if (closed_at.get(bead_id) !== known.closed_at) {
        closes.delete(bead_id);
        if (!known.settled) {
          log('gave up on what %s delivered', bead_id);
        }
      }
    }
    for (const row of recent) {
      const known = closes.get(row.bead_id) ?? {
        closed_at: Number(row.closed_at),
        looks: 0,
        next_at: 0,
        settled: false
      };
      closes.set(row.bead_id, known);
      if (now() < known.next_at) {
        continue;
      }
      /** @type {Outcome} */
      let outcome = 'later';
      try {
        outcome = await announceClosed(row);
      } catch (err) {
        log('close of %s not judged: %o', row.bead_id, err);
      }
      if (outcome === 'settled') {
        known.next_at = Infinity;
        known.settled = true;
      } else if (outcome === 'absent') {
        const last_look = known.closed_at + LAST_LOOK_MS;
        const next =
          now() + (known.looks === 0 ? FIRST_RECHECK_MS : RECHECK_MS);
        known.next_at =
          now() < last_look ? Math.min(next, last_look) : Infinity;
        known.looks += 1;
      } else {
        known.next_at = 0;
      }
    }
  }

  /** @param {DeliveryScanRow[]} rows */
  async function announce(rows) {
    if (!notify.enabled()) {
      // Turning them on again starts over, so nothing from the silent time is
      // announced late.
      notices.forget(start_name);
      closes.clear();
      return;
    }
    const open = rows.filter((row) => row.status !== 'closed');
    if (!notices.get(start_name)) {
      const builds = Object.values(store.snapshot(workspace).attempts).filter(
        isBuild
      );
      const recorded = open.every(
        ({ bead_id, metadata }) =>
          // The Worker has yet to announce a PR its own run just opened.
          isBuilding(
            bead_id,
            builds.filter((attempt) => attempt.bead_id === bead_id)
          ) || notices.see(noticeName.prSubmitted(metadata.pr_url))
      );
      if (!recorded || !notices.see(start_name)) {
        return;
      }
    }
    // A PR can stay open longer than the record keeps a name.
    notices.retain(`direct_scan:${workspace}`, [
      start_name,
      ...open.flatMap(({ metadata }) => [
        noticeName.prSubmitted(metadata.pr_url),
        noticeName.prSubmitted(metadata.pr_url, true)
      ])
    ]);
    const since = notices.get(start_name)?.at;
    if (since === undefined) {
      return;
    }
    await announceSubmitted(open);
    await announceCloses(rows, since);
  }

  async function drain() {
    while (waiting) {
      // The scan's own caller goes first.
      await new Promise((resolve) => setImmediate(resolve));
      const rows = waiting;
      waiting = null;
      try {
        await announce(rows);
      } catch (err) {
        log('direct session scan failed for %s: %o', workspace, err);
      }
    }
    running = null;
  }

  return {
    /**
     * Take the newest scan. The caller does not wait: a slow GitHub or git read
     * here must hold up neither the PR list nor the merge queue. While one scan
     * is being judged only the newest of the next ones is kept.
     *
     * @param {DeliveryScanRow[]} rows
     * @returns {Promise<void>} Settles when nothing is left to judge; never
     * rejects.
     */
    observe(rows) {
      waiting = rows;
      running ??= drain();
      return running;
    }
  };
}
