/**
 * The provider posts of `#beads-worker` (UI-r7q6 "공급자 글"): ⏳ issues waiting
 * for a provider, ✅ started again, 🔀 moved to another account, and 🚨 stopped
 * until a person acts. Issues stopped by the same limit share one post, whatever
 * their repository or model.
 *
 * Nobody tells this module what happened. Each call only says that a queue may
 * have changed, and the saved queue is compared with the groups saved here. So
 * the verdict never depends on which caller spoke first, a repeated call changes
 * nothing, and a restart continues from the record. The queue is read at the
 * call; everything slower runs after it, one step at a time, and no hold, resume
 * or probe waits for that.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { accountDisplayName } from '../../app/utils/account-display-name.js';
import { resumeHoldText } from '../../app/utils/failure-sentences.js';
import { debug } from '../logging.js';
import { noticeName } from './channel-notices.js';
import {
  SENDER,
  headline,
  localTime,
  publicLine,
  publicText,
  reasonText,
  repoLabel
} from './notify.js';
import { readStopped } from './provider-stops.js';

/** @import {AccountNameRow} from '../../app/utils/account-display-name.js' */
/** @import {ProviderChange, Stopped} from './provider-stops.js' */
/** @import {Queue} from './queue-store.js' */

const default_log = debug('worker:provider-notices');

/** The row of the channel-notice record that holds {@link State}. */
const STATE = 'provider_groups';
/** The list under which that record keeps every name still in use here. */
const LIST = 'provider';

/** How long after its first post a ✅ or 🔀 still takes in another issue. */
const GATHER_MS = 10 * 60 * 1000;
/** How long a group nothing waits in is kept, to finish an edit it still owes. */
const SETTLED_KEPT_MS = 24 * 60 * 60 * 1000;
/** How many issues one post names before `외 N건`. */
const ISSUES_SHOWN = 10;
/** Ten of these lines have to fit into one Discord message. */
const TITLE_MAX = 40;

/** How long a title or an account list may hold a post up. */
const LOOKUP_MS = 5 * 1000;
/**
 * How long a 🚨 waits for the thread question that would stand for it, counted
 * from the stop, and at least how many looks it gets after a restart.
 */
const QUESTION_WAIT_MS = 30 * 1000;
const QUESTION_POLL_MS = 3 * 1000;
const QUESTION_LOOKS = 2;

/** @type {import('./worker-delivery.js').Asked} */
const NO_THREADS = { questions: [], waiting: false };

/** @type {Record<string, string>} */
const PROVIDERS = { claude: 'Claude', codex: 'Codex', agy: 'Agy' };

/** Why a recovered issue is still waiting, by the scheduler's own reason. */
/** @type {Record<string, string>} */
const DEFERRALS = {
  automatic_resume_disabled: '자동 진행이 꺼져 있음',
  provider_gate: '다른 공급자 보류에 걸림',
  account_unresolved: '이어갈 계정 확인 중',
  bead_running: '같은 이슈가 아직 실행 중'
};

const RESUME_BY_HAND =
  'Worker 화면의 ⋯ 다른 작업에서 [Worker에 작업 재개 요청]을 눌러 주세요';

/** The 🚨 stops that have a title, a cause or a next step of their own. */
/** @type {Record<string, { title?: string, cause?: string, todo: string }>} */
const STOPS = {
  account_unresolved: {
    title: '공급자 대기',
    cause: '어느 계정의 사용량 한도인지 확인하지 못했습니다',
    todo: `계정별 사용량을 확인한 뒤 ${RESUME_BY_HAND}`
  },
  credential: {
    title: '공급자 대기',
    cause: '로그인이 만료됐습니다. 이 멈춤은 계정을 자동으로 바꾸지 않습니다',
    todo: '그 계정으로 다시 로그인해 주세요. 확인되면 자동으로 이어집니다'
  },
  access_disabled: {
    title: '공급자 대기',
    cause:
      '계정의 접근이 중지됐습니다. 이 멈춤은 계정을 자동으로 바꾸지 않습니다',
    todo: '계정의 구독과 접근 권한을 확인하거나, Worker 화면에서 다른 계정으로 이어 주세요'
  },
  no_progress: {
    title: '자동 재개 중단',
    cause: '자동 재개가 커밋 없이 2회 이어졌습니다',
    todo: `작업 상태를 확인한 뒤 ${RESUME_BY_HAND}`
  },
  awaiting_user: { todo: '이슈의 질문에 먼저 답해 주세요' }
};

/**
 * One issue in a group.
 *
 * @typedef {Object} Issue
 * @property {string} workspace
 * @property {string} bead_id
 * @property {string} attempt_id - The attempt the provider stopped.
 * @property {string|null} repo
 * @property {string|null} title - Null until a lookup found it.
 * @property {string} cause - Already in words.
 * @property {number|null} resets_at
 * @property {boolean} leaf - Whether a delegated run met the limit.
 * @property {number} since - When it stopped.
 * @property {string|null} note - Why it still waits, already in words.
 * @property {string} [child] - The run that continued it. An issue without one
 * still waits, in ✅ for a free slot.
 * @property {string|null} [from]
 * @property {string|null} [to]
 * @property {number} [waited_ms]
 */
/**
 * One post. `runner` and `account` are what its issues have in common: whose
 * limit they wait for, or which account they left.
 *
 * @typedef {Object} Group
 * @property {string} id - The name its post is recorded under.
 * @property {'wait'|'back'|'switch'|'stop'} kind
 * @property {string} runner
 * @property {string|null} account - Null for an outage of the whole provider.
 * @property {number} at - When its first issue came.
 * @property {number} touched
 * @property {string} cause - The last issue's, for a post nothing waits in.
 * @property {string} [reason] - The code behind a 🚨.
 * @property {Issue[]} issues
 * @property {Record<string, string>} names - Account names already looked up.
 * @property {string} [text] - What the post is confirmed to say.
 */
/**
 * @typedef {Object} State
 * @property {Record<string, number>} workspaces - When each workspace was first
 * seen. What it already held then is recorded without a post.
 * @property {Group[]} groups
 */
/**
 * @typedef {Object} ProviderPort
 * @property {() => Queue} queue
 * @property {Pick<ReturnType<typeof import('./notify.js').createNotifier>, 'enabled'|'postNotice'|'reviseNotice'|'canRevise'>} notifier
 * @property {(bead_id: string) => Promise<string|null>|string|null} title
 * @property {(runner: string) => Promise<readonly AccountNameRow[]|null>} accounts
 * @property {(bead_id: string) => Promise<import('./worker-delivery.js').Asked|null>} [asked] -
 * What the issue's thread asks. Null in a repository without issue threads, and
 * a rejection while the answer is unknown.
 */
/** @typedef {ReturnType<typeof createProviderNotices>} ProviderNotices */

/** @param {string} runner */
function providerLabel(runner) {
  return PROVIDERS[runner] ?? runner;
}

/**
 * Whether nothing continued this issue yet.
 *
 * @param {Issue} issue
 */
function waits(issue) {
  return issue.child === undefined;
}

/** @param {string} code */
function refusalWords(code) {
  const held = resumeHoldText(code);
  return held
    ? `${held} (${publicLine(code)})`
    : (reasonText(code) ?? '알 수 없음');
}

/** @param {number} ms */
function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) {
    return '1분 미만';
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return [
    days ? `${days}일` : null,
    hours ? `${hours}시간` : null,
    minutes % 60 ? `${minutes % 60}분` : null
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * @param {Issue} issue
 * @param {Array<string|null>} parts
 */
function issueLine(issue, parts) {
  const chars = Array.from(
    (publicText(issue.title) ?? '').replace(/\s+/g, ' ').trim()
  );
  const title =
    chars.length > TITLE_MAX
      ? `${chars.slice(0, TITLE_MAX).join('')}…`
      : chars.join('');
  return [
    issue.repo,
    [issue.bead_id, title].filter(Boolean).join(' '),
    issue.leaf ? '하위 실행' : null,
    ...parts
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The value all issues agree on, or null.
 *
 * @template T
 * @param {Issue[]} issues
 * @param {(issue: Issue) => T} pick
 * @returns {T|null}
 */
function shared(issues, pick) {
  const values = new Set(issues.map(pick));
  return values.size === 1 ? [...values][0] : null;
}

/** @param {Group} group */
function groupText(group) {
  const { issues } = group;
  /** @param {string|null|undefined} key */
  const nameOf = (key) =>
    key ? (group.names[key] ?? (key.includes('@') ? key : null)) : null;
  const owner = [providerLabel(group.runner), nameOf(group.account)]
    .filter(Boolean)
    .join(' · ');
  const shown = issues.slice(0, ISSUES_SHOWN);
  const rest =
    issues.length > shown.length
      ? [`외 ${issues.length - shown.length}건`]
      : [];

  if (group.kind === 'wait') {
    const cause = issues[0]?.cause ?? group.cause;
    /** @param {Issue} issue */
    const resets = (issue) =>
      issue.resets_at === null ? null : localTime(issue.resets_at);
    const reset = shared(issues, resets);
    return [
      `${SENDER} ⏳ 공급자 대기 — ${owner} ${cause}`,
      ...(reset ? [`풀리는 시각: ${reset}`] : []),
      ...shown.map((issue) => {
        const own_reset = reset ? null : resets(issue);
        return `· ${issueLine(issue, [
          issue.cause === cause ? null : issue.cause,
          own_reset ? `풀리는 시각 ${own_reset}` : null,
          issue.note
        ])}`;
      }),
      ...rest,
      ...(issues.length === 0 ? ['기다리는 이슈 없음'] : [])
    ].join('\n');
  }

  if (group.kind === 'switch') {
    const to = shared(issues, (issue) => nameOf(issue.to));
    return [
      `${SENDER} 🔀 계정 전환 — ${owner}${to ? ` → ${to}` : ''}`,
      ...shown.map((issue) => {
        const own_to = to ? null : nameOf(issue.to);
        return `· ${issueLine(issue, [issue.cause, own_to ? `→ ${own_to}` : null])}`;
      }),
      ...rest
    ].join('\n');
  }

  const waited = Math.max(...issues.map((issue) => issue.waited_ms ?? 0), 0);
  return [
    `${SENDER} ✅ 공급자 회복 — ${owner}`,
    `기다린 시간: ${duration(waited)}`,
    ...shown.map((issue) => {
      const from = nameOf(issue.from);
      const to = nameOf(issue.to);
      return waits(issue)
        ? `자리 대기: ${issueLine(issue, [])}`
        : `다시 시작: ${issueLine(issue, [
            from && to && from !== to ? `${from} → ${to}` : null
          ])}`;
    }),
    ...rest
  ].join('\n');
}

/** @param {Group} group */
function stopText(group) {
  const [issue] = group.issues;
  const code = group.reason ?? '';
  const stop = Object.hasOwn(STOPS, code) ? STOPS[code] : null;
  const name = group.account ? group.names[group.account] : null;
  return [
    headline(
      `${SENDER} 🚨 ${stop?.title ?? '자동 재개 실패'}`,
      issue.bead_id,
      issue.title
    ),
    `이유: ${stop?.cause ? `${stop.cause} (${code})` : refusalWords(code)}`,
    ...(name ? [`계정: ${providerLabel(group.runner)} · ${name}`] : []),
    ...(issue.leaf ? ['멈춘 곳: 하위 실행'] : []),
    `할 일: ${stop?.todo ?? RESUME_BY_HAND}`,
    ...(issue.repo ? [`리포: ${issue.repo}`] : [])
  ].join('\n');
}

/**
 * One instance serves every workspace: two repositories waiting for one account
 * share a post.
 *
 * @param {{
 *   notices: Pick<import('./channel-notices.js').ChannelNotices, 'get'|'see'|'keep'|'retain'>,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<unknown>,
 *   log?: (...args: any[]) => void
 * }} deps
 */
export function createProviderNotices(deps) {
  const { notices } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? default_log;
  const sleep = deps.sleep ?? ((ms) => delay(ms, undefined, { ref: false }));
  /** @type {Map<string, ProviderPort>} */
  const ports = new Map();
  /** @type {State|null} */
  let state = null;
  /** @type {Promise<unknown>} */
  let steps = Promise.resolve();
  /** The last queue reading of each workspace, to skip an unchanged one. */
  /** @type {Map<string, string>} */
  const last_reading = new Map();
  /** The newest text each posted group was asked to say. */
  /** @type {Map<string, string>} */
  const wanted = new Map();
  /** @type {Set<string>} */
  const ringing = new Set();
  /** Whether posts left behind by the last process still have to be checked. */
  let unchecked = true;

  /** @returns {State} */
  function current() {
    if (!state) {
      const saved = notices.get(STATE)?.data;
      state =
        saved?.workspaces && Array.isArray(saved.groups)
          ? saved
          : { workspaces: {}, groups: [] };
    }
    return /** @type {State} */ (state);
  }

  /**
   * @param {State} next
   * @returns {boolean} False when it could not be saved; nothing is posted then.
   */
  function save(next) {
    if (!notices.keep(STATE, next)) {
      last_reading.clear();
      return false;
    }
    state = next;
    return true;
  }

  /** @param {() => Promise<void>|void} step */
  function enqueue(step) {
    steps = steps.then(step).catch((err) => {
      log('provider notice step failed: %o', err);
      // Nothing was skipped as already told.
      last_reading.clear();
    });
  }

  /** @returns {ProviderPort|undefined} */
  function anyPort() {
    return ports.values().next().value;
  }

  /**
   * Whether another issue can still be written into this post.
   *
   * @param {string} id
   */
  function editable(id) {
    const row = notices.get(id);
    return !row || (!!row.message && anyPort()?.notifier.canRevise() === true);
  }

  /**
   * @param {State} next
   * @param {string} workspace
   * @param {string} attempt_id
   */
  function waitingIssue(next, workspace, attempt_id) {
    for (const group of next.groups) {
      const issue = group.issues.find(
        (row) =>
          row.attempt_id === attempt_id &&
          row.workspace === workspace &&
          waits(row)
      );
      if (issue) {
        return { group, issue };
      }
    }
    return null;
  }

  /**
   * @param {State} next
   * @param {{ group: Group, issue: Issue }} place
   * @param {number} at
   */
  function take(next, { group, issue }, at) {
    group.issues.splice(group.issues.indexOf(issue), 1);
    group.cause = issue.cause;
    group.touched = at;
    if (group.kind === 'stop') {
      next.groups.splice(next.groups.indexOf(group), 1);
    }
  }

  /**
   * @param {string} id
   * @param {Group['kind']} kind
   * @param {Pick<Group, 'runner'|'account'>} key
   * @param {Issue} issue
   * @param {number} at
   * @returns {Group}
   */
  function newGroup(id, kind, { runner, account }, issue, at) {
    return {
      id,
      kind,
      runner,
      account,
      at,
      touched: at,
      cause: issue.cause,
      issues: [issue],
      names: {}
    };
  }

  /**
   * Put an issue into the open post it belongs to, or into a new one. A ⏳ stays
   * open while someone waits in it; a workspace that is no longer attached
   * cannot show that, so it holds no post open.
   *
   * @param {State} next
   * @param {'wait'|'back'|'switch'} kind
   * @param {Pick<Group, 'runner'|'account'>} key
   * @param {Issue} issue
   * @param {number} at
   */
  function join(next, kind, key, issue, at) {
    const group = next.groups.find(
      (row) =>
        row.kind === kind &&
        row.runner === key.runner &&
        row.account === key.account &&
        (kind === 'wait'
          ? row.issues.some((other) => ports.has(other.workspace))
          : at - row.at < GATHER_MS) &&
        editable(row.id)
    );
    if (group) {
      group.issues.push(issue);
      group.touched = at;
      return;
    }
    const id = `provider_${kind}:${randomBytes(8).toString('hex')}`;
    next.groups.push(newGroup(id, kind, key, issue, at));
  }

  /**
   * Let go of the issues a person took down or continued. First, because a post
   * nobody waits in any more takes in no new issue.
   *
   * @param {State} next
   * @param {string} workspace
   * @param {Stopped[]} stopped
   * @param {number} at
   */
  function dropGone(next, workspace, stopped, at) {
    const present = new Set(stopped.map((stop) => stop.attempt_id));
    for (const group of [...next.groups]) {
      for (const issue of [...group.issues]) {
        if (
          issue.workspace === workspace &&
          waits(issue) &&
          !present.has(issue.attempt_id)
        ) {
          take(next, { group, issue }, at);
        }
      }
    }
  }

  /**
   * Tell the start of the run that continues a stopped attempt: in the ✅ of the
   * account it waited for, or in a 🔀 when it never waited.
   *
   * @param {State} next
   * @param {Issue} issue - As its queue describes it now.
   * @param {{ group: Group, issue: Issue }|null} place - Where it waited.
   * @param {Pick<Group, 'runner'|'account'>} key
   * @param {Stopped & { child: NonNullable<Stopped['child']> }} stop
   * @param {number} at
   * @returns {string|null} The run told here; null when it is not news.
   */
  function tellStart(next, issue, place, key, stop, at) {
    const { id, kind, from, to } = stop.child;
    const told = next.groups
      .flatMap((group) => group.issues)
      .find((row) => row.attempt_id === stop.attempt_id && !waits(row));
    const news =
      stop.child.at >= next.workspaces[issue.workspace] &&
      told?.child !== id &&
      !notices.get(noticeName.started(id));
    if (news && told) {
      // It took over from a run whose conversation was missing.
      told.child = id;
      told.to = to;
    } else if (news && (place || kind !== 'provider_wait')) {
      const switched = !place && kind === 'account_switch';
      Object.assign(issue, {
        child: id,
        from: switched ? from : (stop.own ?? key.account),
        to: issue.leaf ? null : to,
        waited_ms: Math.max(0, at - issue.since)
      });
      if (place?.group.kind === 'back' && editable(place.group.id)) {
        Object.assign(place.issue, issue);
        place.group.touched = at;
        return id;
      }
      join(
        next,
        switched ? 'switch' : 'back',
        switched ? { runner: stop.runner, account: from } : key,
        issue,
        at
      );
    }
    if (place) {
      take(next, place, at);
    }
    return news ? id : null;
  }

  /**
   * Move one workspace's issues to where its queue now puts them.
   *
   * @param {State} next
   * @param {string} workspace
   * @param {Stopped[]} stopped
   * @param {ProviderChange} change
   * @param {number} at
   * @returns {string[]} The runs whose start is told here, not on its own.
   */
  function follow(next, workspace, stopped, change, at) {
    dropGone(next, workspace, stopped, at);
    const { moved, deferred } = change;
    if (moved) {
      const issue = next.groups
        .flatMap((group) => group.issues)
        .find((row) => row.child === moved.attempt_id);
      if (issue && !issue.leaf) {
        issue.to ??= moved.account;
      }
    }
    /** @type {string[]} */
    const started = [];
    for (const stop of stopped) {
      const place = waitingIssue(next, workspace, stop.attempt_id);
      const known = place && !stop.held ? place.issue : stop;
      const key = place && !stop.held ? place.group : stop;
      /** @type {Issue} */
      const issue = {
        workspace,
        bead_id: stop.bead_id,
        attempt_id: stop.attempt_id,
        repo: repoLabel(stop.repo),
        title: place?.issue.title ?? null,
        cause: known.cause,
        resets_at: known.resets_at,
        leaf: stop.leaf || place?.issue.leaf === true,
        since: place?.issue.since ?? stop.since ?? at,
        note: null
      };
      /** @param {'wait'|'back'} kind */
      const move = (kind) => {
        if (
          place?.group.kind === kind &&
          place.group.runner === key.runner &&
          place.group.account === key.account
        ) {
          Object.assign(place.issue, issue);
          return;
        }
        if (place) {
          take(next, place, at);
        }
        join(next, kind, key, issue, at);
      };

      const { child } = stop;
      const deferral =
        deferred?.attempt_id === stop.attempt_id ? deferred.reason : null;
      if (child) {
        const run = tellStart(next, issue, place, key, { ...stop, child }, at);
        if (run) {
          started.push(run);
        }
      } else if (stop.now === 'stopped') {
        const id = `provider_stop:${JSON.stringify([stop.attempt_id, stop.reservation])}`;
        if (place?.group.id !== id) {
          if (place) {
            take(next, place, at);
          }
          next.groups.push({
            ...newGroup(id, 'stop', key, issue, at),
            reason: stop.reason
          });
        }
      } else if (stop.now === 'waiting') {
        if (stop.reason) {
          issue.note = `재개를 다시 시도함: ${refusalWords(stop.reason)}`;
        }
        move('wait');
      } else if (deferral === 'slots_full') {
        // A reserved switch that has not waited yet is told when it starts.
        if (place || !stop.switching) {
          issue.waited_ms = place?.issue.waited_ms ?? at - issue.since;
          move('back');
        }
      } else if (deferral) {
        issue.note = DEFERRALS[deferral] ?? refusalWords(deferral);
        move('wait');
      }
    }
    return started;
  }

  /**
   * @param {Array<{ workspace: string, stopped: Stopped[], change: ProviderChange }>} readings
   * @param {number} at
   */
  async function apply(readings, at) {
    const next = structuredClone(current());
    /** @type {string[]} */
    const started = [];
    /** @type {string[]} */
    const silent = [];
    for (const { workspace, stopped, change } of readings) {
      const first = !Object.hasOwn(next.workspaces, workspace);
      const before = new Set(next.groups.map((group) => group.id));
      if (first) {
        next.workspaces[workspace] = at;
      }
      started.push(...follow(next, workspace, stopped, change, at));
      if (first) {
        silent.push(
          ...next.groups
            .map((group) => group.id)
            .filter((id) => !before.has(id))
        );
      }
    }
    next.groups = next.groups.filter(
      (group) =>
        group.issues.some(waits) || at - group.touched < SETTLED_KEPT_MS
    );
    const changed = !isDeepStrictEqual(next, current());
    if (changed) {
      if (!silent.every((id) => notices.see(id)) || !save(next)) {
        return;
      }
    }
    for (const id of started) {
      notices.see(noticeName.started(id));
    }
    if (changed || unchecked) {
      unchecked = false;
      await publish();
    }
  }

  /**
   * One lookup that may neither fail nor hang.
   *
   * @template T
   * @param {() => Promise<T>|T} lookup
   * @param {number} [ms]
   * @returns {Promise<T|null>} Null when it gave no answer.
   */
  async function bounded(lookup, ms = LOOKUP_MS) {
    const stop = new AbortController();
    try {
      return await Promise.race([
        lookup(),
        delay(ms, null, { ref: false, signal: stop.signal })
      ]);
    } catch (err) {
      log('provider notice lookup failed: %o', err);
      return null;
    } finally {
      stop.abort();
    }
  }

  /**
   * Fill in the titles and account names a post still lacks.
   *
   * @param {Group} group
   */
  async function label(group) {
    const keys = [
      group.account,
      ...group.issues.flatMap((issue) => [issue.from, issue.to])
    ].filter((key) => key && !Object.hasOwn(group.names, key));
    const port = anyPort();
    const [rows] = await Promise.all([
      port && keys.length > 0
        ? bounded(() => port.accounts(group.runner))
        : null,
      ...group.issues
        .filter((issue) => issue.title === null)
        .map(async (issue) => {
          const owner = ports.get(issue.workspace);
          issue.title =
            (owner && (await bounded(() => owner.title(issue.bead_id)))) ||
            null;
        })
    ]);
    for (const key of keys) {
      const name = accountDisplayName(rows, key, '');
      if (name) {
        group.names[/** @type {string} */ (key)] = name;
      }
    }
  }

  /** Bring every post up to what its group says. */
  async function publish() {
    const port = anyPort();
    if (!port) {
      return;
    }
    if (!port.notifier.enabled()) {
      // Turning notifications on later replays nothing.
      for (const { id } of current().groups) {
        notices.see(id);
      }
      retainNames();
      return;
    }
    const next = structuredClone(current());
    for (const group of next.groups) {
      const row = notices.get(group.id);
      if (group.kind === 'stop') {
        if (!row) {
          void ring(structuredClone(group));
        }
        continue;
      }
      if (row ? !row.message : group.issues.length === 0) {
        continue;
      }
      await label(group);
      const text = groupText(group);
      if (!row) {
        await port.notifier.postNotice({ name: group.id, text });
        if (notices.get(group.id)?.message) {
          group.text = text;
          wanted.set(group.id, text);
        }
      } else if ((wanted.get(group.id) ?? group.text) !== text) {
        revise(port, group.id, text);
      }
    }
    if (!isDeepStrictEqual(next, current())) {
      save(next);
    }
    retainNames();
  }

  /** Keep the record of every group still held here, however old it gets. */
  function retainNames() {
    const ids = current().groups.map((group) => group.id);
    notices.retain(LIST, [STATE, ...ids]);
    for (const id of wanted.keys()) {
      if (!ids.includes(id)) {
        wanted.delete(id);
      }
    }
  }

  /**
   * Rewrite a post without waiting for it: a failed edit is tried again minutes
   * later, and the next post must not wait for that. Only a confirmed text is
   * saved, so a restart repeats an edit nobody saw arrive.
   *
   * @param {ProviderPort} port
   * @param {string} id
   * @param {string} text
   */
  function revise(port, id, text) {
    wanted.set(id, text);
    void port.notifier.reviseNotice(id, text).then((edited) => {
      if (edited) {
        enqueue(() => {
          const next = structuredClone(current());
          const group = next.groups.find((row) => row.id === id);
          if (group) {
            group.text = text;
            save(next);
          }
        });
      }
    });
  }

  /**
   * Post one 🚨. It runs beside the other posts, because the question it may
   * have to look for can take half a minute.
   *
   * @param {Group} group
   */
  async function ring(group) {
    const [issue] = group.issues;
    const port = ports.get(issue.workspace);
    if (!port || ringing.has(group.id)) {
      return;
    }
    ringing.add(group.id);
    try {
      await label(group);
      const asked =
        group.reason === 'awaiting_user' && (await threadAsks(port, group));
      await port.notifier.postNotice({
        name: group.id,
        text: stopText(group),
        mention: !asked,
        bead_id: issue.bead_id
      });
    } catch (err) {
      log('provider stop notice failed: %o', err);
    } finally {
      ringing.delete(group.id);
    }
  }

  /**
   * Whether the thread asks what a refused resume waits for, or the stop is over
   * before that is known. A question can come a little later than the refusal,
   * and an old one that already ended says nothing about this stop.
   *
   * @param {ProviderPort} port
   * @param {Group} group
   * @returns {Promise<boolean>}
   */
  async function threadAsks(port, group) {
    const { asked } = port;
    if (!asked) {
      return false;
    }
    const until = group.at + QUESTION_WAIT_MS;
    const most = Math.max(
      QUESTION_LOOKS,
      Math.ceil((until - now()) / QUESTION_POLL_MS)
    );
    /** @type {string[]|null} */
    let known = null;
    // A stuck lookup takes longer than its turn, so the clock counts as well.
    for (
      let looks = 0;
      looks < most && (looks < QUESTION_LOOKS || now() < until);
      looks += 1
    ) {
      /** @type {Awaited<ReturnType<typeof asked>>|undefined} */
      const found = await bounded(
        async () => (await asked(group.issues[0].bead_id)) ?? NO_THREADS,
        QUESTION_POLL_MS
      );
      if (found === NO_THREADS) {
        return false;
      }
      if (
        found?.waiting ||
        found?.questions.some((id) => known !== null && !known.includes(id)) ||
        !current().groups.some((row) => row.id === group.id)
      ) {
        return true;
      }
      known ??= found?.questions ?? null;
      await sleep(QUESTION_POLL_MS);
    }
    return false;
  }

  /**
   * Read a workspace's queue now and tell what changed later. Workspaces with an
   * issue in an open post are read too, so nobody joins a post whose issues are
   * all gone. Never throws.
   *
   * @param {string} workspace
   * @param {ProviderChange} [change]
   */
  function changed(workspace, change = {}) {
    try {
      const at = now();
      const workspaces = new Set(
        current()
          .groups.flatMap((group) => group.issues)
          .filter(waits)
          .map((issue) => issue.workspace)
      );
      // Last, so that what it adds meets the others as they are now.
      workspaces.delete(workspace);
      workspaces.add(workspace);
      /** @type {Array<{ workspace: string, stopped: Stopped[], change: ProviderChange }>} */
      const readings = [];
      for (const name of workspaces) {
        const port = ports.get(name);
        if (!port) {
          continue;
        }
        const told = name === workspace ? change : {};
        const stopped = readStopped(port.queue(), at, told);
        const reading = JSON.stringify([stopped, told]);
        if (last_reading.get(name) !== reading) {
          last_reading.set(name, reading);
          readings.push({ workspace: name, stopped, change: told });
        }
      }
      if (readings.length > 0) {
        enqueue(() => apply(readings, at));
      }
    } catch (err) {
      log('provider notice reading failed for %s: %o', workspace, err);
    }
  }

  return {
    changed,
    /**
     * Take a workspace in. Its first reading ever only records what is there;
     * after a restart it finishes the posts the last process left behind.
     *
     * @param {string} workspace
     * @param {ProviderPort} port
     * @returns {() => void} Lets the workspace go.
     */
    register(workspace, port) {
      ports.set(workspace, port);
      last_reading.delete(workspace);
      unchecked = true;
      changed(workspace, { boot: true });
      return () => {
        if (ports.get(workspace) === port) {
          ports.delete(workspace);
        }
      };
    }
  };
}
