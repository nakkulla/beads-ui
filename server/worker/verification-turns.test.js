import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  createVerificationQueue,
  digest,
  privateRecord,
  savePrivate
} from './verification-queue.js';
import {
  LandingIssue,
  createLandingTurns,
  operationContext,
  operationTurn
} from './verification-turns.js';

/** @type {string} */
let home;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-turns-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/**
 * Take the landing turn of a PR twice around one finished full check. The
 * host stands in memory and answers each result lookup from `replies`.
 *
 * @param {any[]} replies
 * @param {Record<string,unknown>} [check]
 */
async function reacquired(replies, check = {}) {
  const repo = path.join(home, 'beads-ui');
  fs.mkdirSync(repo);
  /** @param {...string} args */
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'fixture',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'fixture',
        GIT_COMMITTER_EMAIL: 'test@example.invalid'
      }
    }).trim();
  git('init', '-qb', 'main');
  git('remote', 'add', 'origin', repo);
  git('commit', '-qm', 'base', '--allow-empty');
  const base_sha = git('rev-parse', 'HEAD');
  const head_sha = '9'.repeat(40);
  const candidate = digest([base_sha, head_sha]);
  const turn = {
    state: 'waiting',
    ticket: 1,
    fence: 0,
    generation: 1,
    attempts: 0,
    attempt_limit: 1,
    child_live: false,
    priority: 'pr',
    candidate,
    base_sha
  };
  const finished = {
    ...turn,
    state: 'finished',
    ticket: 2,
    attempts: 1,
    exit: 0,
    confirmed_ms: 1,
    ...check
  };
  /** @type {any[]} */
  const asked = [];
  const host = createVerificationQueue(home);
  host.supports = async () => true;
  host.call = async (action, request) => {
    if (action === 'adopt-result') {
      asked.push(request.required_check);
      const verification = replies.shift();
      if (!verification) {
        throw new Error('reply lost');
      }
      return {
        ...turn,
        verification: verification.usable
          ? {
              ticket: 2,
              generation: 1,
              candidate,
              base_sha,
              exit: 0,
              started_ms: 1,
              finished_ms: 1,
              confirmed_ms: 1,
              ...verification
            }
          : verification
      };
    }
    if (request.request_id === 'one/test') {
      return finished;
    }
    if (action === 'claim') {
      turn.state = 'held';
      turn.fence++;
    } else if (action !== 'status') {
      turn.state = action === 'yield' ? 'paused' : 'waiting';
    }
    return { ...turn };
  };
  const clock = { now: Date.now, sleep: async () => {} };
  const acquire = () =>
    createLandingTurns(repo, host, clock).acquire({
      repo,
      origin: 'origin',
      branch: 'main',
      base_sha,
      head_sha,
      pr_url: 'https://github.com/fixture/beads-ui/pull/1',
      bead_id: 'UI-1',
      active: () => true,
      authority_key: 'approval',
      refresh: async () => base_sha
    });
  /**
   * @param {string} id
   * @param {any} token
   */
  async function open(id, token) {
    operationTurn(id, { token, checkout: repo, tree: 'tree' }, host);
    const file = await operationContext(
      id,
      {
        repo_id: repo,
        deploy_worktree: repo,
        target_sha: head_sha,
        target_base: 'main',
        target_tree: 'tree',
        effective_base_sha: base_sha,
        subjects: [{ bead_id: 'UI-1', merged_sha: head_sha }]
      },
      host
    );
    return privateRecord(String(file)).reference;
  }
  const first = await acquire();
  await open('one', first.token);
  const root = path.join(host.directory, digest('one/test'));
  savePrivate(root + '.binding', { stage: 'repo-ops-test' });
  savePrivate(root + '.command', {
    command_sha256: 'a'.repeat(64),
    fence: first.token.fence
  });
  await first.recover(new LandingIssue('landing_read_failed'));
  const second = await acquire();
  return {
    asked,
    fences: [first.token.fence, second.token.fence],
    candidate,
    base_sha,
    reopen: () => open('two', second.token)
  };
}

test('binds a finished check to the turn acquired again when the host calls it usable', async () => {
  const h = await reacquired([{ usable: true, reason: null }]);

  const reference = await h.reopen();

  expect(h.fences).toEqual([1, 2]);
  expect(reference.adopted).toEqual({
    fence: 2,
    candidate: h.candidate,
    base_sha: h.base_sha,
    checks: { test: { command_sha256: 'a'.repeat(64), fence: 1 } }
  });
  expect(h.asked).toEqual([
    { stage: 'repo-ops-test', command_sha256: 'a'.repeat(64) }
  ]);
});

test.each([
  ['a failure', { exit: 1 }],
  ['another candidate', { candidate: 'b'.repeat(64) }],
  ['another base', { base_sha: 'b'.repeat(40) }],
  ['an unconfirmed result', { confirmed_ms: undefined }]
])(
  'keeps a finished check spent when the usable answer describes %s',
  async (_, evidence) => {
    const h = await reacquired([{ usable: true, reason: null, ...evidence }]);

    const reopened = h.reopen();

    await expect(reopened).rejects.toMatchObject({
      code: 'landing_check_exhausted'
    });
  }
);

test.each(['missing', 'pending', 'superseded', 'unconfirmed'])(
  'keeps a finished check spent when the host answers %s',
  async (reason) => {
    const h = await reacquired([{ usable: false, reason }]);

    const reopened = h.reopen();

    await expect(reopened).rejects.toMatchObject({
      code: 'landing_check_exhausted'
    });
    expect(h.asked).toHaveLength(1);
  }
);

test('asks the host once more when its answer is lost', async () => {
  const h = await reacquired([null, { usable: true, reason: null }]);

  const reference = await h.reopen();

  expect(reference.adopted.checks).toHaveProperty('test');
  expect(h.asked).toHaveLength(2);
});

test('keeps a finished check spent after two lost answers', async () => {
  const h = await reacquired([null, null]);

  const reopened = h.reopen();

  await expect(reopened).rejects.toMatchObject({
    code: 'landing_check_exhausted'
  });
  expect(h.asked).toHaveLength(2);
});

test.each([
  ['another base', { base_sha: 'b'.repeat(40) }],
  ['another candidate', { candidate: 'b'.repeat(64) }]
])('skips the host lookup for a check of %s', async (_, check) => {
  const h = await reacquired([{ usable: true, reason: null }], check);

  const reopened = h.reopen();

  await expect(reopened).rejects.toMatchObject({
    code: 'landing_check_exhausted'
  });
  expect(h.asked).toEqual([]);
});
