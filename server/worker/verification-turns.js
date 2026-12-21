/**
 * PR delivery owns its turn. No queue operation creates a merge authority.
 *
 * @import {VerificationQueue} from './verification-queue.js'
 * @typedef {ReturnType<typeof createLandingTurns>} LandingTurns
 * @typedef {Awaited<ReturnType<LandingTurns['acquire']>>} LandingTurn
 * @typedef {{repo:string,origin:string,branch:string,base_sha:string,head_sha:string,pr_url:string,bead_id:string,manual_key?:string|null,active:()=>boolean}} Target
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { publishCheck } from './verification-display.js';
import {
  createVerificationQueue,
  digest,
  privateRecord,
  privateSequence,
  savePrivate
} from './verification-queue.js';

const git = promisify(execFile);

/**
 * @param {Target} target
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
 * @param {string} workspace
 * @param {VerificationQueue} [host]
 */
export function createLandingTurns(
  workspace,
  host = createVerificationQueue()
) {
  /** @param {string} url */
  const file = (url) =>
    path.join(host.directory, 'pr-' + digest([workspace, url]));
  /** @param {string} url */
  const pending = (url) => privateSequence(file(url)).history.at(-1);
  /** @param {string} [url] */
  async function enabled(url) {
    const available = await host.supports('turn');
    if (!available && url && pending(url)) {
      throw new Error('pending managed landing');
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
    if (status.state === 'writing' && status.write_sha === head) {
      await host.call('observe', {
        ...original,
        fence: status.fence,
        observation: 'included'
      });
    }
  }

  /** @param {Target} target */
  async function acquire(target) {
    const { repo, branch, base_sha, head_sha, bead_id, pr_url, active } =
      target;
    if (
      !active() ||
      !/^[a-f0-9]{40}$/.test(head_sha) ||
      !/^[a-f0-9]{40}$/.test(base_sha)
    ) {
      throw new Error('landing candidate unavailable');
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
      throw new Error('landing owner changed');
    }
    const identity = {
      version: 1,
      request_id: prior.request_id,
      owner: prior.owner
    };
    let status = await host
      .call('submit', prior)
      .catch(() => host.call('status', identity));
    const new_head = !history.some((row) => row.head_sha === head_sha);
    const new_click =
      request.manual_key &&
      !history.some((row) => row.manual_key === request.manual_key);
    if (
      status.state === 'paused' &&
      status.reason === 'not_landed' &&
      status.child_live === false &&
      status.candidate === prior.candidate &&
      status.write_sha === prior.head_sha &&
      (new_head || new_click) &&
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
    const data = {
      ...request,
      owner: prior.owner,
      request_id: prior.request_id
    };
    const changed = prior.candidate !== candidate;
    if (
      status.state === 'writing' ||
      status.state === 'landed' ||
      status.attempts >= status.attempt_limit
    ) {
      throw new Error('landing observation required');
    }
    if (
      ['waiting', 'held'].includes(status.state) &&
      !fresh &&
      prior.owner_pid !== process.pid
    ) {
      throw new Error('landing owner still live');
    }
    if (changed) {
      if (status.state === 'held' || status.state === 'waiting') {
        await host.call('yield', { ...prior, fence: status.fence });
      }
      if (status.candidate !== candidate) {
        status = await host.call('retarget', {
          ...data,
          previous_candidate: prior.candidate
        });
      }
      savePrivate(filename, data);
    }
    if (status.state === 'paused') {
      status = await host.call('resume', data);
      savePrivate(filename, data);
    }
    try {
      while (status.state === 'waiting') {
        if (!active()) {
          throw new Error('landing no longer authorized');
        }
        status = await host.call('claim', data);
        if (status.state === 'waiting') {
          publishCheck(workspace, bead_id, {
            kind: 'test',
            phase: 'turn',
            since_ms: status.accepted_ms,
            at_ms: Date.now(),
            ahead: status.ahead,
            base_changed: changed
          });
          await delay(
            Math.min(5000, Math.max(100, status.next_check_ms - Date.now()))
          );
        }
      }
      if (
        status.state !== 'held' ||
        !active() ||
        !Number.isSafeInteger(status.fence) ||
        status.fence <= 0
      ) {
        throw new Error('landing not held');
      }
    } catch (error) {
      await host
        .call('yield', { ...data, fence: status.fence })
        .catch(() => {});
      publishCheck(workspace, bead_id, null);
      throw error;
    }
    publishCheck(workspace, bead_id, null);
    const token = { ...data, fence: status.fence };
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
        !row.cancelled
      );
    }
    return {
      token,
      authorized: active,
      current,
      async begin() {
        if (issuing) {
          throw new Error('landing already issued');
        }
        issuing = true;
        if (
          !(await current()) ||
          (await destination(target)) !== remote ||
          !active()
        ) {
          throw new Error('stale landing turn');
        }
        const remote_ref = 'refs/heads/' + branch;
        if (
          (await readGit(target, [
            'ls-remote',
            '--exit-code',
            remote,
            remote_ref
          ])) !==
            base_sha + '\t' + remote_ref ||
          !active()
        ) {
          throw new Error('landing base moved');
        }
        // Only the sender may reconcile a lost begin-write reply as absent.
        if (
          !savePrivate(
            filename + '.write-' + token.fence,
            { ticket: status.ticket, head_sha },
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
            const observed = await host.call('status', token);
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
      },
      /** @param {'included'|'absent'|'unknown'} observation */
      async observe(observation) {
        if (!writing) {
          throw new Error('no landing attempt');
        }
        await host.call('observe', {
          ...token,
          observation,
          settled: observation === 'absent'
        });
        if (observation !== 'unknown') {
          released = true;
        }
      },
      async release() {
        if (!writing && !released) {
          released = true;
          await host.call('yield', token);
        }
      }
    };
  }
  return { enabled, acquire, included };
}

/**
 * @param {string} operation
 * @param {any} [binding]
 */
export function operationTurn(operation, binding) {
  const host = createVerificationQueue();
  const file = path.join(host.directory, 'operation-' + digest(operation));
  if (binding) {
    savePrivate(file, binding);
  }
  return { file, record: privateRecord(file) };
}

/**
 * @param {any} binding
 * @param {string} checkout
 * @param {string} target
 */
export async function currentOperationTurn(binding, checkout, target) {
  const { token, tree } = binding;
  if (token.head_sha !== target || binding.checkout !== checkout || !tree) {
    return false;
  }
  const host = createVerificationQueue();
  const row = await host.call('status', token);
  if (row.state !== 'held' || row.fence !== token.fence || row.cancelled) {
    return false;
  }
  const { stdout } = await git(
    'git',
    ['ls-remote', '--exit-code', token.remote, 'refs/heads/' + token.branch],
    { cwd: token.worktree, timeout: 30000 }
  );
  return stdout.trim() === token.base_sha + '\trefs/heads/' + token.branch;
}
