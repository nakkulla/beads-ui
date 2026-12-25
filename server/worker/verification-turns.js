/**
 * PR delivery owns its turn. No queue operation creates a merge authority.
 *
 * @import {VerificationQueue} from './verification-queue.js'
 * @typedef {ReturnType<typeof createLandingTurns>} LandingTurns
 * @typedef {Awaited<ReturnType<LandingTurns['acquire']>>} LandingTurn
 * @typedef {{repo:string,origin:string,branch:string,base_sha:string,head_sha:string,pr_url:string,bead_id:string,manual_key?:string|null,active:()=>boolean,authority_key?:string,approved_head_sha?:string|null,refresh?:(recovering?:boolean)=>Promise<string>,deadline_ms?:number,progress?:{operation_id:string,related_sha256:string}}} Target
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { SEAT_WAIT_EXPIRED } from '../../app/utils/failure-sentences.js';
import { VERIFY_CANDIDATE_MOVED } from '../../app/utils/github-wait.js';
import { isMetadataWaitVerdict } from './completion-wait-reason.js';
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
 * @returns {Promise<Record<string,{command_sha256:string,fence:number}>|null>}
 */
async function reusableChecks(host, token, reference, stages) {
  /** @param {string} stage */
  const root = (stage) =>
    path.join(host.directory, digest(reference.request_id + '/' + stage));
  /** @type {Record<string,{command_sha256:string,fence:number}>} */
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
  return { enabled, acquire, included };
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
