/**
 * PR delivery owns its turn. No queue operation creates a merge authority.
 *
 * @import {VerificationQueue} from './verification-queue.js'
 * @typedef {ReturnType<typeof createLandingTurns>} LandingTurns
 * @typedef {Awaited<ReturnType<LandingTurns['acquire']>>} LandingTurn
 * @typedef {ReturnType<typeof createSendConfirmation>} SendConfirmation
 * @typedef {{repo:string,origin:string,branch:string,base_sha:string,head_sha:string,pr_url:string,bead_id:string,manual_key?:string|null,active:()=>boolean,authority_key?:string,held_keys?:string[],approved_head_sha?:string|null,refresh?:(recovering?:boolean)=>Promise<string>,deadline_ms?:number,progress?:{operation_id:string,related_sha256:string}}} Target
 * `held_keys` are the authorities a hold of the PR ended before anything was
 * sent (UI-yvny §2).
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { SEAT_WAIT_EXPIRED } from '../../app/utils/failure-sentences.js';
import { VERIFY_CANDIDATE_MOVED } from '../../app/utils/github-wait.js';
import { isMetadataWaitVerdict } from './completion-wait-reason.js';
import {
  DEFAULT_START_TOLERANCE_MS,
  inspectProcess
} from './process-controller.js';
import { publishCheck } from './verification-display.js';
import {
  createVerificationQueue,
  digest,
  privateRecord,
  privateSequence,
  savePrivate
} from './verification-queue.js';

const git = promisify(execFile);
const RETRY_MS = [2000, 5000, 15000];
/** @type {Map<string,(validate:()=>Promise<boolean>,operation_id:string,operation:any,priority:boolean)=>Promise<any>>} */
const launch_checks = new Map();

export class LandingIssue extends Error {
  /**
   * @param {string} code
   * @param {string} [base_sha]
   */
  constructor(code, base_sha) {
    super(
      code === 'landing_base_moved'
        ? 'landing base moved'
        : code === 'landing_write_unconfirmed' ||
            code === 'landing_write_exhausted'
          ? 'landing observation required'
          : code
    );
    this.code = code;
    this.base_sha = base_sha;
  }
}

/**
 * Whether a check waits for a person because it never got a seat in time.
 *
 * @param {any} row
 */
export function awaitsPerson(row) {
  return row.state === 'paused' && row.reason === 'seat_wait';
}

/**
 * A lost host reply must not spend another transition. The host confirms
 * the linked turn at resume, including same-candidate fence replacements.
 * A check held for a person stays held on its new turn, and a resume without
 * an answer the host takes returns it as it is. The caller ends without a run.
 *
 * @param {VerificationQueue} host
 * @param {'retarget'|'resume'} action
 * @param {any} request
 * @param {any} previous
 */
export async function transitionPrCheck(host, action, request, previous) {
  const next = await host.call(action, request).catch(() =>
    host.call('status', {
      version: 1,
      owner: request.owner,
      request_id: request.request_id
    })
  );
  const changed =
    action === 'retarget' && previous.candidate !== request.candidate;
  if (
    next.ticket !== previous.ticket ||
    next.generation !== previous.generation + Number(changed) ||
    next.attempts !== previous.attempts ||
    next.attempt_limit !== previous.attempt_limit ||
    next.candidate !== request.candidate ||
    next.base_sha !== request.base_sha ||
    next.child_live ||
    next.cancelled ||
    !(
      next.state === 'waiting' ||
      (awaitsPerson(previous) && awaitsPerson(next)) ||
      (action === 'retarget' &&
        next.state === 'paused' &&
        next.reason === 'approval')
    )
  ) {
    throw new LandingIssue('landing_check_unconfirmed');
  }
  return next;
}

/**
 * Find the finished checks that a turn acquired again can land on. The host
 * judges only the full check and confirms its recorded exit even when nobody
 * read the result, so a shorter one it does not know counts by its own
 * confirmed exit. Every submitted check has to count, or none does.
 *
 * @param {VerificationQueue} host
 * @param {any} token
 * @param {any} reference
 * @param {string[]} stages
 * @returns {Promise<Record<string,{command_sha256:string,fence:number,generation:number}>|null>}
 */
async function reusableChecks(host, token, reference, stages) {
  /** @param {string} stage */
  const root = (stage) =>
    path.join(host.directory, digest(reference.request_id + '/' + stage));
  /** @type {Record<string,{command_sha256:string,fence:number,generation:number}>} */
  const checks = {};
  /** @param {any} run */
  const passed = (run) =>
    run.exit === 0 &&
    run.candidate === token.candidate &&
    run.base_sha === token.base_sha;
  try {
    if (
      !privateRecord(root('test') + '.command') ||
      !(await host.supports('adopt'))
    ) {
      return null;
    }
    for (const stage of stages) {
      if (!privateRecord(root(stage) + '.binding')) {
        continue;
      }
      const command = privateRecord(root(stage) + '.command');
      const row = await host.call('status', {
        version: 1,
        request_id: reference.request_id + '/' + stage,
        owner: token.owner
      });
      if (
        !command ||
        row.state !== 'finished' ||
        !passed(row) ||
        (stage !== 'test' && !row.confirmed_ms)
      ) {
        return null;
      }
      const query = {
        ...token,
        required_check: {
          stage: 'repo-ops-' + stage,
          command_sha256: command.command_sha256
        }
      };
      const { verification } = await host
        .call('adopt-result', query)
        .catch(() => host.call('adopt-result', query));
      if (
        verification?.usable === true
          ? !passed(verification) || !verification.confirmed_ms
          : stage === 'test' || verification?.reason !== 'missing'
      ) {
        return null;
      }
      checks[stage] = {
        command_sha256: command.command_sha256,
        generation: row.generation,
        fence: command.fence
      };
    }
    return checks;
  } catch {
    // Without an answer the ordinary recovery decides.
    return null;
  }
}

/** @param {string} workspace */
function checkStages(workspace) {
  return workspace === 'dotfiles'
    ? ['required', 'bd-release-guard', 'bd-release-tier']
    : ['install', 'typecheck', 'build', 'test'];
}

/**
 * @param {string} root
 * @param {string} stage
 */
function checkRequest(root, stage) {
  return root + (stage === 'required' ? '' : '/' + stage);
}

/**
 * Ask the host about each check that was submitted under one root id. Null is
 * a check whose state the host did not tell.
 *
 * @param {VerificationQueue} host
 * @param {any} token
 * @param {string} root
 */
async function submittedChecks(host, token, root) {
  const dotfiles = token.workspace === 'dotfiles';
  /** @type {any[]} */
  const rows = [];
  for (const stage of checkStages(token.workspace)) {
    const request_id = checkRequest(root, stage);
    if (
      !dotfiles &&
      !privateRecord(path.join(host.directory, digest(request_id) + '.binding'))
    ) {
      continue;
    }
    const identity = { version: 1, request_id, owner: token.owner };
    const row = await host
      .call('status', identity)
      .catch(() => host.call('status', identity))
      .catch(() => null);
    // The host does not know a dotfiles stage that was never submitted.
    if (row || !dotfiles) {
      rows.push(row);
    }
  }
  return rows;
}

/**
 * Whether any check of this verification already ran, under its own requests
 * or those of the script retry.
 *
 * @param {VerificationQueue} host
 * @param {any} token
 * @param {string} request_id
 */
async function checksRan(host, token, request_id) {
  const rows = [
    ...(await submittedChecks(host, token, request_id)),
    ...(await submittedChecks(host, token, request_id + '/retry'))
  ];
  if (
    rows.some(
      (row) =>
        !row || row.child_live || ['running', 'unknown'].includes(row.state)
    )
  ) {
    throw new LandingIssue('landing_check_unconfirmed');
  }
  return rows.some((row) => row.attempts > 0);
}

/**
 * The script id changes with the squash tree. The host check belongs to
 * the first submission, even if the server died before receiving its exit.
 * Keep using that key on unknown responses, so a duplicate cannot run.
 *
 * @param {VerificationQueue} host
 * @param {any} token
 * @param {any} reference
 * @param {number} now
 * @param {boolean} [completed_round]
 */
async function recoverChecks(
  host,
  token,
  reference,
  now,
  completed_round = false
) {
  const dotfiles = token.workspace === 'dotfiles';
  const stages = checkStages(token.workspace);
  /** @type {Awaited<ReturnType<typeof reusableChecks>>} */
  let reusable = null;
  if (!completed_round) {
    delete reference.adopted;
    if (!dotfiles) {
      reusable = await reusableChecks(host, token, reference, stages);
    }
  }
  for (const stage of stages) {
    const request_id = checkRequest(reference.request_id, stage);
    const known =
      reference.tickets[stage] ||
      (!dotfiles &&
        privateRecord(
          path.join(host.directory, digest(request_id) + '.binding')
        ));
    if (!dotfiles && !known) {
      continue;
    }
    const identity = { version: 1, request_id, owner: token.owner };
    const row = await host
      .call('status', identity)
      .catch(() => host.call('status', identity))
      .catch(() => null);
    if (!row && dotfiles && !known) {
      // The pinned script selects its own optional tiers. The same original
      // key still goes to it, including when status cannot confirm a tier.
      continue;
    }
    if (
      !row ||
      row.child_live ||
      row.cancelled ||
      (reference.tickets[stage] && reference.tickets[stage] !== row.ticket)
    ) {
      throw new LandingIssue('landing_check_unconfirmed');
    }
    reference.tickets[stage] = row.ticket;
    if (row.deadline_ms) {
      reference.deadline_ms = Math.min(
        row.deadline_ms,
        reference.deadline_ms ?? Infinity
      );
    }
    if (row.state === 'expired' || now >= (reference.deadline_ms ?? Infinity)) {
      throw new LandingIssue('landing_deadline_expired');
    }
    if (completed_round) {
      // A new repo-operation round has its own physical checks. Only a
      // confirmed, stopped predecessor can leave the current fence.
      if (
        row.state !== 'finished' ||
        !row.confirmed_ms ||
        row.attempts < 1 ||
        row.candidate !== token.candidate ||
        row.base_sha !== token.base_sha ||
        !Number.isInteger(row.exit) ||
        row.exit < 0 ||
        row.exit >= 124
      ) {
        throw new LandingIssue('landing_check_unconfirmed');
      }
      if (!dotfiles) {
        // A reused check still has its receipt under the turn that ran it.
        const fence =
          reference.adopted?.checks[stage]?.fence ?? reference.fence;
        const key =
          digest(request_id) +
          (row.generation === 1 ? '' : '-' + row.generation) +
          '-fence-' +
          fence;
        const original = privateRecord(
          path.join(host.directory, key + '.json')
        )?.request;
        if (
          !original ||
          original.request_id !== request_id ||
          original.owner !== token.owner ||
          original.turn?.fence !== fence ||
          original.candidate !== row.candidate
        ) {
          throw new LandingIssue('landing_check_unconfirmed');
        }
        const limits = (reference.limits ??= {});
        const used = (reference.used ??= {});
        if (original.attempt_limit !== undefined) {
          limits[stage] = Math.min(
            limits[stage] ?? Infinity,
            original.attempt_limit
          );
        }
        used[stage] = (used[stage] || 0) + row.attempts;
        if (used[stage] >= (limits[stage] ?? Infinity)) {
          throw new LandingIssue('landing_check_exhausted');
        }
      }
      continue;
    }
    if (reusable?.[stage]) {
      continue;
    }
    const linked =
      dotfiles &&
      row.candidate === token.candidate &&
      row.base_sha === token.base_sha &&
      row.priority === 'pr';
    if (linked && row.state === 'waiting') {
      continue;
    }
    if (
      !['paused', 'finished'].includes(row.state) ||
      row.exit ||
      (row.state === 'finished' && row.exit !== 0)
    ) {
      throw new LandingIssue('landing_check_unconfirmed');
    }
    if (row.attempts >= row.attempt_limit) {
      throw new LandingIssue('landing_check_exhausted');
    }
    if (row.state === 'finished' && !row.confirmed_ms) {
      const confirmed = await host.call('result', identity);
      if (
        !confirmed.confirmed_ms ||
        confirmed.ticket !== row.ticket ||
        confirmed.exit !== 0
      ) {
        throw new LandingIssue('landing_check_unconfirmed');
      }
    }
    if (dotfiles) {
      const request = {
        ...identity,
        route: 'check',
        owner_pid: process.pid,
        workspace: token.workspace,
        candidate: token.candidate,
        base_sha: token.base_sha,
        turn: token,
        remote: token.remote,
        branch: token.branch,
        worktree: token.worktree,
        bead_id: token.bead_id,
        attempt_id: reference.attempt_id,
        kind: row.kind,
        scope: row.scope,
        stage,
        attempt_limit: row.attempt_limit,
        previous_candidate: row.candidate
      };
      const paused =
        linked && row.reason === 'approval'
          ? row
          : await transitionPrCheck(host, 'retarget', request, row);
      if (paused.state === 'paused') {
        await transitionPrCheck(
          host,
          'resume',
          awaitsPerson(paused)
            ? { ...request, resubmit_id: reference.resubmit_id }
            : request,
          paused
        );
      }
    }
  }
  if (reusable) {
    reference.adopted = {
      fence: token.fence,
      candidate: token.candidate,
      base_sha: token.base_sha,
      checks: reusable
    };
  }
}

/**
 * @param {{repo:string}} target
 * @param {string[]} args
 */
async function readGit(target, args) {
  const { stdout } = await git('git', args, {
    cwd: target.repo,
    timeout: 30000,
    maxBuffer: 65536,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  });
  const text = stdout.trim();
  if (!text || /[\r\n]/.test(text)) {
    throw new Error('ambiguous verification destination');
  }
  return text;
}

/** @param {Target} target */
async function destination(target) {
  const [push, fetch] = await Promise.all([
    readGit(target, ['remote', 'get-url', '--push', '--all', target.origin]),
    readGit(target, ['remote', 'get-url', target.origin])
  ]);
  /** @param {string} url */
  const slug = (url) =>
    /^(?:(?:https?|ssh):\/\/(?:git@)?|git@)github\.com[/:]([^/?#]+\/[^/?#]+?)(?:\.git)?\/?$/i
      .exec(url)?.[1]
      ?.toLowerCase();
  const expected = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/i
    .exec(target.pr_url)?.[1]
    ?.toLowerCase();
  if (path.isAbsolute(push) && push === fetch) {
    return push;
  }
  if (!expected || slug(push) !== expected || slug(fetch) !== expected) {
    throw new Error('unverified PR destination');
  }
  return push;
}

/**
 * @param {{repo:string, branch:string, base_sha:string}} target
 * @param {string} remote
 */
async function checkRemote(target, remote) {
  const ref = 'refs/heads/' + target.branch;
  const line = await readGit(target, [
    'ls-remote',
    '--exit-code',
    remote,
    ref
  ]).catch(() => null);
  const sha = line?.slice(0, 40);
  if (!sha || !/^[a-f0-9]{40}$/.test(sha) || line !== sha + '\t' + ref) {
    throw new LandingIssue('landing_read_failed');
  }
  if (sha !== target.base_sha) {
    throw new LandingIssue('landing_base_moved', sha);
  }
}

/**
 * The gate fetches the current tip before this local ancestry proof.
 *
 * @param {string} repo
 * @param {string} previous
 * @param {string} next
 */
async function proveAdvance(repo, previous, next) {
  if (!/^[a-f0-9]{40}$/.test(next) || !/^[a-f0-9]{40}$/.test(previous)) {
    throw new LandingIssue('landing_read_failed');
  }
  if (previous !== next) {
    try {
      await git(
        'git',
        ['--no-replace-objects', 'merge-base', '--is-ancestor', previous, next],
        { cwd: repo, timeout: 30000 }
      );
    } catch (error) {
      throw new LandingIssue(
        /** @type {any} */ (error).code === 1
          ? 'landing_base_replaced'
          : 'landing_read_failed'
      );
    }
  }
}

/**
 * @param {string} workspace
 * @param {VerificationQueue} [host]
 * @param {{now:()=>number,sleep:(ms:number)=>Promise<void>}} [clock]
 */
export function createLandingTurns(
  workspace,
  host = createVerificationQueue(),
  clock = { now: Date.now, sleep: delay }
) {
  /** @param {string} url */
  const file = (url) =>
    path.join(host.directory, 'pr-' + digest([workspace, url]));
  /** @param {string} url */
  const pending = (url) => privateSequence(file(url)).history.at(-1);
  /** @param {string} [url] */
  async function enabled(url) {
    const available = await host.supports('turn').catch(async () => {
      const original = url && pending(url);
      if (original) {
        await host.call('status', original);
      }
      throw new LandingIssue('landing_turn_unconfirmed');
    });
    if (!available && url && pending(url)) {
      throw new LandingIssue('landing_turn_unconfirmed');
    }
    return available;
  }

  /**
   * @param {string} url
   * @param {string} head
   * @param {string} branch
   */
  async function included(url, head, branch) {
    const original = pending(url);
    if (!original || original.head_sha !== head || original.branch !== branch) {
      return;
    }
    const status = await host.call('status', original);
    if (
      status.state === 'writing' &&
      status.write_sha === head &&
      !status.child_live
    ) {
      await host.call('observe', {
        ...original,
        fence: status.fence,
        observation: 'included'
      });
    }
  }

  /** Turns this process already read as settled, by request id. */
  const settled_writes = new Set();

  /**
   * The turn a merge command was written on.
   *
   * @param {string} url
   * @param {string|null} request_id - Null for the last one of the PR.
   */
  function writtenTurn(url, request_id) {
    const { history, files } = privateSequence(file(url));
    const index =
      request_id === null
        ? history.length - 1
        : history.findIndex((row) => row.request_id === request_id);
    return index < 0 ? null : { row: history[index], file: files[index] };
  }

  /**
   * Whether the server that wrote this turn stopped before the command left:
   * the turn says it would be sent, the send marker is missing, and the server
   * that alone could still send it is gone.
   *
   * @param {{ row: any, file: string }} turn
   * @param {any} status
   */
  function neverSent({ row, file: filename }, status) {
    const marker = privateRecord(filename + '.write-' + status.fence);
    if (
      row.owner_pid === process.pid ||
      marker?.protocol !== 2 ||
      marker.ticket !== status.ticket ||
      marker.head_sha !== status.write_sha ||
      privateRecord(filename + '.send-' + status.fence)
    ) {
      return false;
    }
    try {
      process.kill(row.owner_pid, 0);
      return false;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH';
    }
  }

  /**
   * A turn whose own journal still says `writing` (UI-yvny §4): the only trace
   * an ordinary merge of an earlier version left. The journal does not learn
   * that a session ended the turn, so one read as settled is not named again.
   *
   * @param {string} url
   * @returns {{ request_id: string, head_sha: string, branch: string }|null}
   */
  function unsettled(url) {
    let row = null;
    try {
      row = pending(url);
    } catch {
      // `acquire` meets the same journal and refuses with its own reason.
      return null;
    }
    return row?.recovery?.phase === 'writing' &&
      !settled_writes.has(row.request_id)
      ? row
      : null;
  }

  /**
   * How the turn of a sent merge command stands on the host.
   *
   * @param {string} url
   * @param {string|null} request_id - Null for the PR's last turn.
   * @param {string} head_sha
   * @returns {Promise<{ request_id: string, state: 'writing'|'unsent'|'not_landed'|'other' }|null>}
   * Null when the PR has no such turn for this commit.
   */
  async function writeOf(url, request_id, head_sha) {
    const turn = writtenTurn(url, request_id);
    if (!turn || turn.row.head_sha !== head_sha) {
      return null;
    }
    const { version, owner, request_id: id } = turn.row;
    const status = await host.call('status', {
      version,
      owner,
      request_id: id
    });
    if (status.state === 'paused' && status.reason === 'not_landed') {
      settled_writes.add(id);
      return { request_id: id, state: 'not_landed' };
    }
    if (status.state !== 'writing' || status.write_sha !== head_sha) {
      return { request_id: id, state: 'other' };
    }
    return {
      request_id: id,
      state: neverSent(turn, status) ? 'unsent' : 'writing'
    };
  }

  /**
   * The counterpart of `included` for a merge confirmed not landed: give the
   * branch back. The caller holds the evidence. The host's `child_live` is not
   * part of it, because the host never learned the command's process.
   *
   * @param {string} url
   * @param {string} request_id
   * @returns {Promise<boolean>} Whether the host confirms the turn is over.
   */
  async function notLanded(url, request_id) {
    const turn = writtenTurn(url, request_id);
    if (!turn) {
      return false;
    }
    const { version, owner } = turn.row;
    const identity = { version, owner, request_id };
    let status = await host.call('status', identity);
    if (status.state === 'writing') {
      status = await host
        .call('observe', {
          ...turn.row,
          fence: status.fence,
          observation: 'absent',
          settled: true
        })
        .catch(() => host.call('status', identity));
    }
    const over = status.state === 'paused' && status.reason === 'not_landed';
    if (over) {
      settled_writes.add(request_id);
    }
    return over;
  }

  /** @param {Target} target */
  async function acquire(target) {
    const { repo, branch, head_sha, bead_id, pr_url, active } = target;
    let base_sha = target.base_sha;
    if (
      !active() ||
      !/^[a-f0-9]{40}$/.test(head_sha) ||
      !/^[a-f0-9]{40}$/.test(base_sha)
    ) {
      throw new LandingIssue(
        active() ? 'landing_candidate_changed' : 'landing_authority_changed'
      );
    }
    const remote = await destination(target);
    const candidate = digest([base_sha, head_sha]);
    const root = file(pr_url);
    const request = {
      version: 1,
      owner: randomUUID(),
      request_id: randomUUID(),
      owner_pid: process.pid,
      route: 'pr',
      stage: 'landing',
      workspace: path.basename(repo),
      worktree: repo,
      kind: 'test',
      scope: 'full',
      remote,
      branch,
      base_sha,
      candidate,
      bead_id,
      ...(target.deadline_ms ? { deadline_ms: target.deadline_ms } : {}),
      ...(target.authority_key ? { authority_key: target.authority_key } : {}),
      manual_key: target.manual_key || null,
      head_sha
    };
    let fresh = savePrivate(root, request, true);
    const { history, file: next } = privateSequence(root);
    let prior = history.at(-1);
    let filename =
      history.length === 1
        ? root
        : root + '.after-' + digest(history.at(-2).request_id);
    if (
      prior.worktree !== repo ||
      prior.remote !== remote ||
      prior.branch !== branch ||
      prior.bead_id !== bead_id
    ) {
      throw new LandingIssue('landing_owner_changed');
    }
    const identity = {
      version: 1,
      request_id: prior.request_id,
      owner: prior.owner
    };
    let status = prior.recovery
      ? await host.call('status', identity)
      : await host
          .call('submit', prior)
          .catch(() => host.call('status', identity));
    const new_head = !history.some((row) => row.head_sha === head_sha);
    const new_click =
      request.manual_key &&
      !history.some((row) => row.manual_key === request.manual_key);
    const approved_head =
      new_head &&
      target.authority_key &&
      target.approved_head_sha === head_sha &&
      prior.authority_key !== target.authority_key;
    if (
      ((status.state === 'paused' &&
        status.reason === 'not_landed' &&
        (new_click || approved_head || (!prior.authority_key && new_head))) ||
        (['paused', 'cancelled', 'expired'].includes(status.state) &&
          prior.authority_key &&
          !status.attempts &&
          (new_click || approved_head) &&
          prior.authority_key !== target.authority_key)) &&
      status.child_live === false &&
      status.candidate === prior.candidate &&
      (!status.attempts || status.write_sha === prior.head_sha) &&
      active()
    ) {
      if (!savePrivate(next, request, true)) {
        throw new Error('landing reentry already claimed');
      }
      prior = request;
      fresh = true;
      filename = next;
      status = await host
        .call('submit', request)
        .catch(() => host.call('status', request));
    }
    if (
      status.state === 'writing' &&
      prior.owner_pid !== process.pid &&
      !status.child_live
    ) {
      const marker = privateRecord(filename + '.write-' + status.fence);
      if (
        marker?.protocol === 2 &&
        marker.ticket === status.ticket &&
        marker.head_sha === status.write_sha &&
        !privateRecord(filename + '.send-' + status.fence)
      ) {
        let gone = false;
        try {
          process.kill(prior.owner_pid, 0);
        } catch (error) {
          gone = /** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH';
        }
        if (gone) {
          status = await host.call('observe', {
            ...prior,
            fence: status.fence,
            observation: 'absent',
            settled: true
          });
        }
      }
    }
    if (status.state === 'writing' || status.state === 'landed') {
      throw new LandingIssue('landing_write_unconfirmed');
    }
    if (status.attempts >= status.attempt_limit) {
      throw new LandingIssue('landing_write_exhausted');
    }
    if (
      ['waiting', 'held'].includes(status.state) &&
      !fresh &&
      prior.owner_pid !== process.pid
    ) {
      throw new LandingIssue('landing_owner_changed');
    }
    const { recovery, ...original } = prior;
    const journal = recovery || {
      ticket: status.ticket,
      moves: [],
      reads: 0,
      checks: []
    };
    const managed = !!target.refresh;
    if (
      journal.ticket !== status.ticket ||
      status.cancelled ||
      status.state === 'cancelled'
    ) {
      throw new LandingIssue('landing_owner_changed');
    }
    // Transfer only verification authority. The original landing ticket,
    // deadline and write budget remain unchanged across failed rounds.
    const grant = target.progress;
    if (managed && grant && prior.authority_key !== target.authority_key) {
      const last = journal.checks.at(-1);
      if (
        !prior.authority_key ||
        !target.authority_key ||
        request.manual_key ||
        prior.manual_key ||
        prior.head_sha !== head_sha ||
        target.approved_head_sha !== head_sha ||
        prior.base_sha !== base_sha ||
        status.candidate !== candidate ||
        !/^[a-f0-9]{64}$/.test(grant.related_sha256) ||
        last?.state !== 'failed' ||
        last.operation_id !== grant.operation_id ||
        last.base_sha !== base_sha ||
        last.fence !== status.fence ||
        last.successor ||
        journal.stop ||
        status.state !== 'paused' ||
        !['yielded', 'check_failed'].includes(status.reason) ||
        status.attempts !== 0 ||
        status.child_live !== false ||
        !active()
      ) {
        throw new LandingIssue('landing_authority_changed');
      }
      const reference = journal.verification;
      if (reference) {
        await recoverChecks(host, original, reference, clock.now(), true);
        journal.prior_limits = reference.limits;
        journal.prior_used = reference.used;
        journal.prior_deadline_ms = reference.deadline_ms;
        last.reference = reference;
        delete journal.verification;
      } else if (status.reason === 'check_failed') {
        throw new LandingIssue('landing_check_unconfirmed');
      }
      if (!active()) {
        throw new LandingIssue('landing_authority_changed');
      }
      last.successor = { ...grant, authority_key: target.authority_key };
      journal.progress = grant;
      original.authority_key = target.authority_key;
    }
    // A hold took the authority away, not the approval of this commit, and
    // nothing was sent under it. The same turn goes on, with its checks and
    // what is left of its limits.
    if (
      managed &&
      !grant &&
      !journal.progress &&
      prior.authority_key &&
      target.held_keys?.includes(prior.authority_key) &&
      prior.head_sha === head_sha &&
      !status.attempts &&
      !status.child_live
    ) {
      original.authority_key = target.authority_key;
    }
    if (
      managed &&
      (recovery || prior.authority_key) &&
      (prior.head_sha !== head_sha ||
        original.authority_key !== target.authority_key ||
        (journal.progress &&
          (journal.progress.operation_id !== grant?.operation_id ||
            journal.progress.related_sha256 !== grant?.related_sha256)))
    ) {
      throw new LandingIssue('landing_authority_changed');
    }
    let data = original;
    /** @param {string} phase */
    function checkpoint(phase) {
      if (managed) {
        Object.assign(journal, {
          phase,
          fence: status.fence,
          generation: status.generation,
          attempts: status.attempts,
          attempt_limit: status.attempt_limit,
          deadline_ms: status.deadline_ms ?? original.deadline_ms ?? null
        });
        savePrivate(filename, { ...data, recovery: journal });
      }
    }
    /**
     * A missing acknowledgement can only be replaced by the matching receipt.
     *
     * @param {string} action
     * @param {any} payload
     * @param {string[]} expected
     */
    async function transition(action, payload, expected) {
      const row = await host.call(action, payload).catch(() =>
        host.call('status', {
          version: 1,
          request_id: data.request_id,
          owner: data.owner
        })
      );
      if (
        row.ticket !== journal.ticket ||
        row.candidate !== payload.candidate ||
        row.base_sha !== payload.base_sha ||
        !expected.includes(row.state) ||
        row.cancelled ||
        (action === 'yield' && row.fence !== payload.fence)
      ) {
        throw new LandingIssue('landing_turn_unconfirmed');
      }
      status = row;
    }
    function deadlineMs() {
      return Math.min(
        status.deadline_ms ?? Infinity,
        original.deadline_ms ?? Infinity,
        journal.verification?.deadline_ms ?? Infinity,
        journal.prior_deadline_ms ?? Infinity
      );
    }
    function authorized() {
      const deadline = deadlineMs();
      if (status.state === 'expired' || (deadline && clock.now() >= deadline)) {
        throw new LandingIssue('landing_deadline_expired');
      }
      if (!active()) {
        throw new LandingIssue('landing_authority_changed');
      }
    }
    async function yieldTurn() {
      if (
        status.child_live ||
        status.attempts ||
        !['paused', 'held', 'waiting'].includes(status.state)
      ) {
        throw new LandingIssue('landing_turn_unconfirmed');
      }
      if (status.state !== 'paused') {
        await transition('yield', { ...data, fence: status.fence }, ['paused']);
      }
      checkpoint('wait');
    }
    /**
     * Record the intent before yielding. A restart completes the yield, or
     * continues from the host's already-paused generation.
     *
     * @param {LandingIssue} issue
     */
    async function defer(issue) {
      authorized();
      const next = issue.base_sha;
      const previous = journal.moves.at(-1)?.next ?? data.base_sha;
      let step = journal.reads;
      if (issue.code === 'landing_base_moved' && next) {
        step = journal.moves.length;
        journal.reads = 0;
        if (next !== previous && step < RETRY_MS.length) {
          journal.moves.push({ previous, next, fence: status.fence });
        }
      } else if (issue.code === 'landing_read_failed') {
        journal.reads++;
        if (Number.isFinite(deadlineMs())) {
          step = Math.min(step, RETRY_MS.length - 1);
        }
      } else {
        throw issue;
      }
      journal.reason = issue.code;
      journal.previous_candidate = data.candidate;
      if (step >= RETRY_MS.length) {
        journal.stop = next
          ? 'landing_refresh_exhausted'
          : 'landing_read_unconfirmed';
      }
      journal.next_check_ms = journal.stop
        ? null
        : Math.min(clock.now() + RETRY_MS[step], deadlineMs());
      checkpoint('yield');
      await yieldTurn();
      if (journal.stop) {
        throw new LandingIssue(journal.stop);
      }
    }
    // A retarget may have committed just before the server was interrupted.
    if (status.candidate !== data.candidate) {
      if (
        journal.phase !== 'retarget' ||
        status.candidate !== journal.next_candidate ||
        status.candidate !== digest([status.base_sha, head_sha])
      ) {
        throw new LandingIssue('landing_owner_changed');
      }
      data = {
        ...data,
        candidate: status.candidate,
        base_sha: status.base_sha
      };
      checkpoint('resume');
    }
    if (managed && journal.phase === 'yield') {
      await yieldTurn();
    }
    if (journal.stop && managed) {
      throw new LandingIssue(journal.stop);
    }
    if (
      managed &&
      journal.phase !== 'wait' &&
      base_sha !== data.base_sha &&
      journal.moves.at(-1)?.next !== base_sha
    ) {
      await defer(new LandingIssue('landing_base_moved', base_sha));
    }
    while (
      target.refresh &&
      (journal.phase === 'wait' || journal.phase === 'retarget')
    ) {
      authorized();
      const remaining = journal.next_check_ms - clock.now();
      if (remaining > 0) {
        await clock.sleep(remaining);
      }
      authorized();
      try {
        base_sha = await target.refresh(true);
        authorized();
        if ((await destination(target)) !== remote) {
          throw new LandingIssue('landing_owner_changed');
        }
        const move = journal.moves.at(-1);
        if (move) {
          await proveAdvance(repo, move.previous, move.next);
        }
        const last = move?.next ?? data.base_sha;
        if (base_sha !== last) {
          await proveAdvance(repo, last, base_sha);
          await defer(new LandingIssue('landing_base_moved', base_sha));
          continue;
        }
        if (journal.reason === 'landing_read_failed') {
          await checkRemote({ repo, branch, base_sha }, remote);
        }
        break;
      } catch (error) {
        if (
          !(error instanceof LandingIssue) ||
          !['landing_read_failed', 'landing_base_moved'].includes(error.code)
        ) {
          throw error;
        }
        await defer(error);
      }
    }
    authorized();
    const changed = data.base_sha !== base_sha || data.head_sha !== head_sha;
    const updated = {
      ...data,
      ...request,
      owner: prior.owner,
      request_id: prior.request_id,
      base_sha,
      candidate: digest([base_sha, head_sha]),
      owner_pid: process.pid
    };
    if (changed) {
      if (status.state === 'held' || status.state === 'waiting') {
        await yieldTurn();
      }
      journal.next_candidate = updated.candidate;
      checkpoint('retarget');
      await transition(
        'retarget',
        { ...updated, previous_candidate: data.candidate },
        ['paused']
      );
    }
    data = updated;
    if (status.state === 'paused') {
      checkpoint('resume');
      if (!managed) {
        savePrivate(filename, data);
      }
      authorized();
      await transition('resume', data, ['waiting', 'held']);
    }
    try {
      while (status.state === 'waiting') {
        authorized();
        checkpoint('claim');
        await transition('claim', data, ['waiting', 'held']);
        if (status.state === 'waiting') {
          publishCheck(workspace, bead_id, {
            kind: 'test',
            phase: 'turn',
            since_ms: status.accepted_ms,
            at_ms: Date.now(),
            ahead: status.ahead,
            base_changed: changed
          });
          await clock.sleep(
            Math.min(5000, Math.max(100, status.next_check_ms - clock.now()))
          );
        }
      }
      if (
        status.state !== 'held' ||
        !active() ||
        !Number.isSafeInteger(status.fence) ||
        status.fence <= 0
      ) {
        throw new LandingIssue('landing_turn_unconfirmed');
      }
    } catch (error) {
      await host
        .call('yield', { ...data, fence: status.fence })
        .catch(() => {});
      publishCheck(workspace, bead_id, null);
      throw error;
    }
    publishCheck(workspace, bead_id, null);
    checkpoint('held');
    const token = { ...data, fence: status.fence };
    const launch_key = digest([token.owner, token.request_id, token.fence]);
    if (target.refresh) {
      const refresh = target.refresh;
      launch_checks.set(
        launch_key,
        async (validate, operation_id, operation, priority) => {
          authorized();
          const latest = await refresh();
          authorized();
          if (latest !== base_sha) {
            throw new LandingIssue('landing_base_moved', latest);
          }
          if (!(await validate())) {
            throw new LandingIssue('landing_owner_changed');
          }
          authorized();
          if (!priority) {
            return null;
          }
          if (
            journal.progress &&
            !journal.verification &&
            operation.retry_of !== journal.progress.operation_id
          ) {
            throw new LandingIssue('landing_check_unconfirmed');
          }
          // Only a person's own retry of a held check carries one.
          const { resubmit_id } = operation;
          const begin = () => ({
            request_id: operation_id,
            attempt_id: operation.attempt_id,
            deadline_ms: Number.isFinite(deadlineMs()) ? deadlineMs() : null,
            ...(journal.prior_limits
              ? {
                  limits: { ...journal.prior_limits },
                  used: { ...journal.prior_used }
                }
              : {}),
            tickets: {},
            fence: token.fence,
            ...(resubmit_id ? { answered: resubmit_id } : {})
          });
          let reference = (journal.verification ??= begin());
          if (!resubmit_id) {
            delete reference.resubmit_id;
          }
          if (reference.fence !== token.fence) {
            try {
              if (resubmit_id && reference.answered !== resubmit_id) {
                if (await checksRan(host, token, reference.request_id)) {
                  // The finished checks spent their attempts, and the checkout
                  // they prepared is gone. The person runs all of them again,
                  // under ids named after this operation. A later operation
                  // that repeats the same answer keeps those.
                  reference = journal.verification = begin();
                } else {
                  reference.answered = reference.resubmit_id = resubmit_id;
                }
              }
              if (reference.fence !== token.fence) {
                await recoverChecks(host, token, reference, clock.now());
              }
            } catch (error) {
              if (error instanceof LandingIssue) {
                journal.stop = error.code;
                checkpoint('checking');
              }
              throw error;
            }
            reference.fence = token.fence;
          }
          authorized();
          checkpoint('checking');
          return reference;
        }
      );
    }
    let writing = false;
    let issuing = false;
    let released = false;
    async function current() {
      if (released || writing || !active()) {
        return false;
      }
      const row = await host.call('status', token);
      return (
        row.state === 'held' &&
        row.fence === token.fence &&
        row.ticket === status.ticket &&
        row.candidate === token.candidate &&
        row.base_sha === token.base_sha &&
        !row.cancelled
      );
    }
    return {
      token,
      priority:
        status.priority === 'pr' &&
        ['beads-ui', 'dotfiles'].includes(token.workspace),
      authorized: active,
      current,
      /** @param {string} operation_id */
      canResume(operation_id) {
        const check = journal.checks.at(-1);
        return (
          !journal.stop &&
          check?.operation_id === operation_id &&
          check.state === 'not_started' &&
          check.base_sha === base_sha &&
          check.fence < token.fence &&
          active()
        );
      },
      /**
       * @param {import('./gh.js').PrDetail} pr
       * @param {string} base
       * @param {string} branch_name
       */
      async validate(pr, base, branch_name) {
        if (!active()) {
          throw new LandingIssue('landing_authority_changed');
        }
        if (
          pr.state !== 'OPEN' ||
          pr.url !== pr_url ||
          pr.number !== Number(pr_url.split('/').at(-1)) ||
          pr.head_sha !== head_sha ||
          pr.base_ref !== branch ||
          branch_name !== branch
        ) {
          throw new LandingIssue('landing_candidate_changed');
        }
        if (!(await current())) {
          throw new LandingIssue('landing_owner_changed');
        }
        if (base !== base_sha) {
          throw new LandingIssue('landing_base_moved', base);
        }
      },
      /**
       * A rejected allocation can pause the parent before a child starts.
       * Only that host state or a refused pre-launch check permits a fresh
       * remote read to establish drift. A failed test is never reclassified.
       *
       * @param {any} result
       * @param {any} [receipt]
       */
      async checked(result, receipt) {
        const row = await host.call('status', token);
        if (
          row.ticket !== journal.ticket ||
          row.fence !== token.fence ||
          row.cancelled ||
          row.child_live
        ) {
          throw new LandingIssue('landing_owner_changed');
        }
        const unready =
          (row.state === 'paused' && row.reason === 'candidate_unconfirmed') ||
          result.code === 'landing_read_failed' ||
          receipt?.reason === 'landing_read_failed';
        const failure = result.code ?? receipt?.reason;
        if (
          result.operation_id &&
          !journal.checks.some(
            (/** @type {any} */ old) => old.operation_id === result.operation_id
          )
        ) {
          journal.checks.push({
            operation_id: result.operation_id,
            base_sha,
            fence: token.fence,
            state: unready
              ? 'not_started'
              : failure === SEAT_WAIT_EXPIRED
                ? failure
                : (receipt?.state ?? result.code ?? 'unknown')
          });
          if (!unready) {
            checkpoint('checked');
          }
        }
        if (unready || failure === 'landing_base_moved') {
          await checkRemote({ repo, branch, base_sha }, remote);
          throw new LandingIssue(
            unready ? 'landing_read_failed' : 'landing_turn_unconfirmed'
          );
        }
        if (
          isMetadataWaitVerdict(failure) ||
          failure === VERIFY_CANDIDATE_MOVED ||
          [
            'landing_owner_changed',
            'landing_check_unconfirmed',
            'landing_check_exhausted',
            'landing_authority_changed',
            'landing_turn_unconfirmed',
            'landing_deadline_expired',
            'landing_read_unconfirmed'
          ].includes(failure)
        ) {
          throw new LandingIssue(failure);
        }
        if (receipt?.state === 'succeeded') {
          if (
            receipt.head_sha !== head_sha ||
            receipt.effective_base_sha !== base_sha ||
            row.state !== 'held' ||
            !active()
          ) {
            throw new LandingIssue(
              active() ? 'landing_owner_changed' : 'landing_authority_changed'
            );
          }
          if (target.refresh) {
            const latest = await target.refresh();
            if (latest !== base_sha) {
              throw new LandingIssue('landing_base_moved', latest);
            }
          }
        }
      },
      /** @param {LandingIssue} issue */
      async recover(issue) {
        if (
          !managed ||
          released ||
          writing ||
          !['landing_base_moved', 'landing_read_failed'].includes(issue.code)
        ) {
          throw issue;
        }
        const row = await host.call('status', token);
        if (
          row.ticket !== journal.ticket ||
          row.fence !== token.fence ||
          row.cancelled ||
          row.child_live ||
          row.attempts ||
          !(
            row.state === 'held' ||
            (row.state === 'paused' && row.reason === 'candidate_unconfirmed')
          )
        ) {
          throw new LandingIssue('landing_owner_changed');
        }
        status = row;
        launch_checks.delete(launch_key);
        await defer(issue);
        released = true;
      },
      async begin() {
        if (
          journal.progress &&
          (journal.checks.at(-1)?.state !== 'succeeded' ||
            journal.checks.at(-1)?.operation_id ===
              journal.progress.operation_id)
        ) {
          throw new LandingIssue('landing_check_unconfirmed');
        }
        if (issuing) {
          throw new Error('landing already issued');
        }
        issuing = true;
        if (
          !(await current()) ||
          (await destination(target)) !== remote ||
          !active()
        ) {
          throw new LandingIssue(
            active() ? 'landing_owner_changed' : 'landing_authority_changed'
          );
        }
        await checkRemote({ repo, branch, base_sha }, remote);
        authorized();
        journal.reads = 0;
        checkpoint('begin-write');
        // Only the sender may reconcile a lost begin-write reply as absent.
        if (
          !savePrivate(
            filename + '.write-' + token.fence,
            {
              ticket: status.ticket,
              head_sha,
              ...(managed ? { protocol: 2 } : {})
            },
            true
          )
        ) {
          throw new Error('landing already issued');
        }
        const write = await host
          .call('begin-write', {
            ...token,
            write_sha: head_sha
          })
          .catch(async (error) => {
            // The remote command is still behind this await. A lost provider
            // acknowledgement cannot mean a remote write was sent by us.
            const observed = await host.call('status', token).catch(() => {
              throw new LandingIssue('landing_write_unconfirmed');
            });
            if (
              observed.state === 'writing' &&
              observed.fence === token.fence &&
              observed.ticket === status.ticket &&
              observed.write_sha === head_sha &&
              !observed.child_live
            ) {
              await host.call('observe', {
                ...token,
                observation: 'absent',
                settled: true
              });
              released = true;
            }
            throw error;
          });
        if (
          write.state !== 'writing' ||
          write.fence !== token.fence ||
          write.write_sha !== head_sha
        ) {
          throw new Error('unconfirmed landing start');
        }
        writing = true;
        status = write;
        checkpoint('writing');
      },
      sending() {
        if (
          !writing ||
          released ||
          !savePrivate(
            filename + '.send-' + token.fence,
            { ticket: status.ticket, head_sha },
            true
          )
        ) {
          throw new LandingIssue('landing_write_unconfirmed');
        }
      },
      /** @param {'included'|'absent'|'unknown'} observation */
      async observe(observation) {
        if (!writing) {
          throw new Error('no landing attempt');
        }
        const observed = await host
          .call('observe', {
            ...token,
            observation,
            settled: observation === 'absent'
          })
          .catch(() => host.call('status', token));
        const expected =
          observation === 'included'
            ? 'landed'
            : observation === 'absent'
              ? 'paused'
              : 'writing';
        if (
          observed.ticket !== journal.ticket ||
          observed.fence !== token.fence ||
          observed.state !== expected ||
          (observation === 'absent' && observed.reason !== 'not_landed')
        ) {
          throw new LandingIssue('landing_write_unconfirmed');
        }
        status = observed;
        checkpoint(expected);
        if (observation !== 'unknown') {
          released = true;
        }
      },
      async release() {
        launch_checks.delete(launch_key);
        if (!writing && !released) {
          released = true;
          const row = await host.call('status', token);
          if (
            row.state === 'held' &&
            row.fence === token.fence &&
            row.ticket === journal.ticket &&
            !row.child_live
          ) {
            await transition('yield', token, ['paused']);
          }
        }
      }
    };
  }
  return { enabled, acquire, included, unsettled, writeOf, notLanded };
}

/**
 * @typedef {import('./gh.js').PrDetail} PrDetail
 * @typedef {import('./gh.js').GhResult<PrDetail>} PrRead
 * @typedef {import('./queue-store.js').MergeSend} MergeSend
 * @typedef {{ prDetail: (repo: string, number: number) => Promise<PrRead>, mergeReservation?: (repo: string, number: number) => Promise<import('./gh.js').GhResult<import('./gh.js').MergeReservation>> }} PrReader
 */
/**
 * What one look at a sent merge found. `none` is a PR with nothing open,
 * `not_open` one that is no longer open, which its own path settles, and
 * `superseded` one whose PR moved past the commit that did not land.
 *
 * @typedef {{ state: 'none'|'not_open'|'superseded' }|{ state: 'open', deadline_at: number }|{ state: 'not_landed', reason: string }} SendOutcome
 */

/**
 * Tell whether the merge commands a workspace sent landed or not (UI-yvny §4).
 *
 * An open PR says nothing by itself: the command may still run, GitHub may
 * have queued the merge, or the answer may have been lost on the way back. So
 * every send is recorded first, and "not landed" needs two things together:
 * the command ended, and what GitHub shows after that end rules the merge out.
 *
 * - The command ended when its exit was saved, or its saved process is gone.
 *   The host's `child_live` would not do: it never learned the process, so it
 *   reads false while the command outlives a stopped server.
 * - GitHub does not merge a draft. Otherwise the deadline has to pass with
 *   neither a merge-queue entry nor an auto-merge request on the PR.
 *
 * Anything unreadable confirms nothing and is looked at again. The turn goes
 * first and the queue follows in one write, so a stop in between leaves a turn
 * already over beside a send that is still open — which the next look, like a
 * turn a session ended, takes as the answer.
 *
 * @param {{
 *   workspace: string,
 *   repo?: string,
 *   store: { snapshot: (workspace: string) => any } & Partial<Pick<ReturnType<typeof import('./queue-store.js').createQueueStore>, 'recordMergeSend'|'noteMergeSend'|'settleUnlandedMerge'>>,
 *   turns?: LandingTurns,
 *   now?: () => number,
 *   waitMs?: () => number,
 *   inspect?: typeof inspectProcess
 * }} deps
 * `waitMs` is how long a send an earlier version left may stay without an
 * answer; 30 minutes when absent.
 */
export function createSendConfirmation(deps) {
  const { workspace, store, turns } = deps;
  const repo = deps.repo ?? workspace;
  const now = deps.now ?? Date.now;
  const waitMs = deps.waitMs ?? (() => 30 * 60 * 1000);
  const inspect = deps.inspect ?? inspectProcess;

  /**
   * @param {string} bead_id
   * @param {string} pr_url
   */
  function callOf(bead_id, pr_url) {
    const call = store.snapshot(workspace).direct_merges?.[bead_id];
    return call?.state === 'calling' && call.pr_url === pr_url ? call : null;
  }

  /**
   * Whether a merge command of this PR has no known outcome yet, read without
   * asking GitHub or the host.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   * @returns {boolean}
   */
  function pending(bead_id, pr_url) {
    return (
      !!store.snapshot(workspace).merge_sends?.[pr_url] ||
      callOf(bead_id, pr_url) !== null ||
      !!turns?.unsettled?.(pr_url)
    );
  }

  /**
   * The open send of a PR. A `calling` or a turn of an earlier version gets a
   * record without evidence: its deadline starts now, because nothing says when
   * the command left, and the card can name why it stays.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   * @returns {Promise<MergeSend|null>}
   */
  async function openSend(bead_id, pr_url) {
    const send = store.snapshot(workspace).merge_sends?.[pr_url];
    if (send) {
      return send;
    }
    const call = callOf(bead_id, pr_url);
    const written = turns?.unsettled?.(pr_url) ?? null;
    const head_sha = call?.head_sha ?? written?.head_sha;
    if (!head_sha) {
      return null;
    }
    const turn =
      (await turns?.writeOf?.(
        pr_url,
        call ? null : (written?.request_id ?? null),
        head_sha
      )) ?? null;
    // An ordinary merge leaves nothing here to settle once its turn is over,
    // and a forced one whose PR turn never wrote was sent on no turn.
    if (!call && !['writing', 'unsent'].includes(turn?.state ?? '')) {
      return null;
    }
    const sent_at = now();
    store.recordMergeSend?.(workspace, {
      request_id: call?.request_id ?? written?.request_id ?? '',
      bead_id,
      pr_url,
      head_sha,
      target_base: call?.target_base ?? written?.branch ?? '',
      turn_id: turn && turn.state !== 'other' ? turn.request_id : null,
      sent_at,
      deadline_at: sent_at + waitMs(),
      process: null,
      exit: null
    });
    return store.snapshot(workspace).merge_sends?.[pr_url] ?? null;
  }

  /**
   * @param {MergeSend} send
   * @returns {MergeSend['exit']|'running'|'unreadable'|'missing'}
   */
  function endOf(send) {
    if (send.exit) {
      return send.exit;
    }
    if (!send.process) {
      return 'missing';
    }
    const seen = inspect(send.process.pid);
    if (!seen.ok || (seen.alive && typeof seen.started_at !== 'number')) {
      return 'unreadable';
    }
    // Another process under the same number means this one is gone.
    return seen.alive &&
      Math.abs(Number(seen.started_at) - send.process.started_at) <=
        DEFAULT_START_TOLERANCE_MS
      ? 'running'
      : { at: now(), reason: null };
  }

  /**
   * @param {MergeSend} send
   * @param {import('./queue-store.js').MergeSendWait} wait
   */
  function noteWait(send, wait) {
    store.noteMergeSend?.(workspace, {
      pr_url: send.pr_url,
      request_id: send.request_id,
      wait
    });
  }

  /**
   * End the request of a merge once a session settled its turn as not landed,
   * whatever became of the PR. Nothing else ends it here: a PR that is closed
   * or left behind says nothing about the merge it was sent.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   * @returns {Promise<boolean>} Whether the request ended.
   */
  async function settleReleased(bead_id, pr_url) {
    // With neither a record nor a call, no request waits for this answer.
    if (
      !store.snapshot(workspace).merge_sends?.[pr_url] &&
      !callOf(bead_id, pr_url)
    ) {
      return false;
    }
    const send = await openSend(bead_id, pr_url);
    const turn = send?.turn_id
      ? await turns
          ?.writeOf(pr_url, send.turn_id, send.head_sha)
          .catch(() => null)
      : null;
    if (!send || turn?.state !== 'not_landed') {
      return false;
    }
    const ended = store.settleUnlandedMerge?.(workspace, {
      pr_url,
      request_id: send.request_id,
      head_sha: null,
      reason: send.exit?.reason ?? 'merge_not_landed'
    });
    return ended?.ok === true;
  }

  /**
   * End the requests a bead left on PRs it no longer waits on, by the rule of
   * {@link settleReleased}. Nobody observes such a PR again, and its request
   * would refuse every [머지] of the PR that followed it.
   *
   * @param {string} bead_id
   * @param {string} pr_url - The PR the bead waits on now.
   * @returns {Promise<boolean>} Whether a request ended.
   */
  async function settleLeft(bead_id, pr_url) {
    const { merge_sends, direct_merges } = store.snapshot(workspace);
    const left = new Set(
      Object.values(merge_sends ?? {})
        .filter((send) => send.bead_id === bead_id)
        .map((send) => send.pr_url)
    );
    const call = direct_merges?.[bead_id];
    if (call?.state === 'calling') {
      left.add(call.pr_url);
    }
    left.delete(pr_url);
    let ended = false;
    for (const url of left) {
      ended = (await settleReleased(bead_id, url)) || ended;
    }
    return ended;
  }

  /**
   * Look at the sent merge of one PR and settle it when the PR is open and the
   * merge is known not to have landed.
   *
   * @param {{ bead_id: string, pr: PrDetail, number: number, read_at: number, gh: PrReader }} input
   * - `read_at` is when the read of `pr` began.
   * @returns {Promise<SendOutcome>}
   */
  async function confirm({ bead_id, pr: seen, number, read_at, gh }) {
    if (seen.state !== 'OPEN') {
      if (
        seen.state === 'CLOSED' &&
        !(await settleReleased(bead_id, seen.url))
      ) {
        const kept = store.snapshot(workspace).merge_sends?.[seen.url];
        if (kept) {
          noteWait(kept, 'pr_closed');
        }
      }
      return { state: 'not_open' };
    }
    const send = await openSend(bead_id, seen.url);
    if (!send) {
      return { state: 'none' };
    }
    /** @param {import('./queue-store.js').MergeSendWait} wait */
    const stays = (wait) => {
      noteWait(send, wait);
      return {
        state: /** @type {const} */ ('open'),
        deadline_at: send.deadline_at
      };
    };
    let pr = seen;
    /**
     * @param {string} [known]
     * @returns {Promise<SendOutcome>}
     */
    const ends = async (known) => {
      const reason =
        known ??
        (pr.is_draft === true
          ? 'pr_draft'
          : (send.exit?.reason ?? 'merge_not_landed'));
      // The merge turn and the poller can look at once. The second to get here
      // must not take back a turn that already carries a newer command.
      const open = store.snapshot(workspace).merge_sends?.[send.pr_url];
      if (open?.sent_at === send.sent_at) {
        if (
          send.turn_id !== null &&
          (await turns?.notLanded(send.pr_url, send.turn_id)) !== true
        ) {
          return stays('evidence_unreadable');
        }
        store.settleUnlandedMerge?.(workspace, {
          pr_url: send.pr_url,
          request_id: send.request_id,
          head_sha: pr.head_sha,
          reason
        });
      }
      return pr.head_sha === send.head_sha
        ? { state: 'not_landed', reason }
        : { state: 'superseded' };
    };

    if (send.turn_id !== null) {
      const turn = await turns
        ?.writeOf(send.pr_url, send.turn_id, send.head_sha)
        .catch(() => null);
      if (!turn || turn.state === 'other') {
        return stays('evidence_unreadable');
      }
      if (turn.state === 'not_landed') {
        return ends();
      }
      if (turn.state === 'unsent') {
        return ends('landing_write_exhausted');
      }
    }
    const end = endOf(send);
    if (end === 'missing') {
      return stays('evidence_missing');
    }
    if (end === 'unreadable') {
      return stays('evidence_unreadable');
    }
    if (end === 'running' || !end) {
      return stays('command_running');
    }
    if (!send.exit) {
      store.noteMergeSend?.(workspace, {
        pr_url: send.pr_url,
        request_id: send.request_id,
        exit: end
      });
    }
    // What the PR said before the command ended rules nothing out.
    if (read_at < end.at) {
      const again = await gh.prDetail(repo, number);
      if (again.state !== 'ok' || again.data.url !== send.pr_url) {
        return stays('evidence_unreadable');
      }
      pr = again.data;
    }
    if (pr.state !== 'OPEN') {
      return { state: 'not_open' };
    }
    const moved = pr.head_sha !== send.head_sha;
    // On a shared turn another commit changes nothing: the turn still names
    // the commit it was written for, and a session has to judge it.
    if (moved && send.turn_id !== null) {
      return stays('commit_changed');
    }
    if (!moved && pr.is_draft === true) {
      return ends();
    }
    if (now() < send.deadline_at) {
      return stays(moved ? 'commit_changed' : 'confirming');
    }
    const reserved = await gh.mergeReservation?.(repo, number);
    if (
      reserved?.state !== 'ok' ||
      reserved.data.url !== send.pr_url ||
      reserved.data.head_sha !== pr.head_sha
    ) {
      return stays('evidence_unreadable');
    }
    if (reserved.data.state !== 'OPEN') {
      return { state: 'not_open' };
    }
    return reserved.data.in_merge_queue || reserved.data.auto_merge
      ? stays('merge_reserved')
      : ends();
  }

  return { pending, confirm, settleLeft };
}

/**
 * @param {string} operation
 * @param {any} [binding]
 * @param {VerificationQueue} [host]
 */
export function operationTurn(
  operation,
  binding,
  host = createVerificationQueue()
) {
  const file = path.join(host.directory, 'operation-' + digest(operation));
  if (binding) {
    savePrivate(file, binding);
  }
  return { file, record: privateRecord(file) };
}

/**
 * Supply only a reference to the owner's original private receipt. Legacy
 * beads-ui already used the adapter before priority-v1 was available.
 *
 * @param {string} operation_id
 * @param {any} operation
 * @param {VerificationQueue} [host]
 */
export async function operationContext(
  operation_id,
  operation,
  host = createVerificationQueue()
) {
  const { record, file } = operationTurn(operation_id, undefined, host);
  if (!record && !operation.verify_turn_required) {
    return undefined;
  }
  const token = record?.token;
  const workspace = path.basename(operation.repo_id);
  if (
    !token ||
    token.worktree !== operation.repo_id ||
    token.workspace !== workspace ||
    token.route !== 'pr' ||
    token.stage !== 'landing' ||
    token.branch !== operation.target_base ||
    token.head_sha !== operation.target_sha ||
    token.base_sha !== operation.effective_base_sha ||
    record.tree !== operation.target_tree ||
    record.checkout !== operation.deploy_worktree ||
    !operation.subjects.some(
      (/** @type {any} */ item) =>
        item.bead_id === token.bead_id && item.merged_sha === token.head_sha
    )
  ) {
    throw new LandingIssue('verify_candidate_mismatch');
  }
  const priority =
    ['beads-ui', 'dotfiles'].includes(workspace) &&
    (await host.supports('priority').catch(async () => {
      await host.call('status', token);
      throw new LandingIssue('landing_turn_unconfirmed');
    }));
  if (record.priority_required && !priority) {
    throw new LandingIssue('landing_turn_unconfirmed');
  }
  // A queued checkout can outlive its original gate read. Only the coordinator
  // owning this exact live turn may re-authorize the delayed launch.
  const check = launch_checks.get(
    digest([token.owner, token.request_id, token.fence])
  );
  if (token.authority_key && !check) {
    throw new LandingIssue('landing_owner_changed');
  }
  const validate = () =>
    currentOperationTurn(
      record,
      operation.deploy_worktree,
      operation.target_sha,
      host,
      priority
    );
  const reference = check
    ? await check(validate, operation_id, operation, priority)
    : null;
  if (reference) {
    const latest = { ...record, reference };
    operationTurn(operation_id, latest, host);
    return reference.request_id === operation_id
      ? file
      : operationTurn(reference.request_id, latest, host).file;
  }
  if (!check && !(await validate())) {
    throw new LandingIssue('landing_owner_changed');
  }
  if (priority || workspace === 'beads-ui') {
    return file;
  }
  return undefined;
}

/**
 * A managed allocation rejected before start carries no script retry.
 * A failed child has a different parent state and keeps its failure path.
 *
 * @param {string} operation_id
 */
export async function checkNotStarted(operation_id) {
  const host = createVerificationQueue();
  const token = operationTurn(operation_id, undefined, host).record?.token;
  if (!token) {
    return false;
  }
  const row = await host.call('status', token);
  return (
    row.fence === token.fence &&
    row.state === 'paused' &&
    row.reason === 'candidate_unconfirmed' &&
    row.child_live === false &&
    row.attempts === 0 &&
    !row.cancelled
  );
}

/**
 * Whether a managed check of this operation waits for a person. A check that
 * was already held ends at once and leaves no record of that run, so the host
 * is asked about the requests themselves.
 *
 * @param {string} operation_id
 * @param {boolean} retried - The run was the operation's own script retry.
 */
export async function checkAwaitsPerson(operation_id, retried) {
  const host = createVerificationQueue();
  const { record } = operationTurn(operation_id, undefined, host);
  if (!['beads-ui', 'dotfiles'].includes(record?.token.workspace)) {
    return false;
  }
  const { token, reference } = record;
  const rows = await submittedChecks(
    host,
    token,
    (reference?.request_id ?? operation_id) + (retried ? '/retry' : '')
  );
  return rows.some(
    (row) => row && awaitsPerson(row) && row.child_live === false
  );
}

/**
 * @param {any} binding
 * @param {string} checkout
 * @param {string} target
 * @param {VerificationQueue} [host]
 * @param {boolean} [priority]
 */
export async function currentOperationTurn(
  binding,
  checkout,
  target,
  host = createVerificationQueue(),
  priority = false
) {
  const { token, tree } = binding;
  if (
    token.head_sha !== target ||
    binding.checkout !== checkout ||
    !tree ||
    token.candidate !== digest([token.base_sha, token.head_sha])
  ) {
    return false;
  }
  const row = await host.call('status', token);
  if (
    row.state !== 'held' ||
    row.fence !== token.fence ||
    row.cancelled ||
    ((priority || binding.priority_required) && row.priority !== 'pr')
  ) {
    return false;
  }
  await checkRemote(
    { repo: token.worktree, branch: token.branch, base_sha: token.base_sha },
    token.remote
  );
  return true;
}
