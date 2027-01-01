import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createQueueStore } from './queue-store.js';
import {
  createVerificationQueue,
  digest,
  privateRecord,
  savePrivate
} from './verification-queue.js';
import {
  LandingIssue,
  createLandingTurns,
  createSendConfirmation,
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

/** A repository that is its own remote, with one commit on `main`. */
function repository() {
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
  return { repo, base_sha: git('rev-parse', 'HEAD') };
}

/**
 * Take the landing turn of a PR twice around one finished full check. The
 * host stands in memory and answers each result lookup from `replies`.
 *
 * @param {any[]} replies
 * @param {Record<string,unknown>} [check]
 */
async function reacquired(replies, check = {}) {
  const { repo, base_sha } = repository();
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
    checks: {
      test: { command_sha256: 'a'.repeat(64), fence: 1, generation: 1 }
    }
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

test('goes on under the next approval of a commit a hold took off its turn, with what is left of its limit (UI-yvny §2)', async () => {
  const { repo, base_sha } = repository();
  const row = {
    state: 'waiting',
    ticket: 7,
    fence: 0,
    generation: 1,
    attempts: 0,
    attempt_limit: 1,
    child_live: false,
    candidate: digest([base_sha, '9'.repeat(40)]),
    base_sha
  };
  const host = createVerificationQueue(home);
  host.supports = async () => true;
  host.call = async (action) => {
    if (action === 'claim') {
      row.state = 'held';
      row.fence++;
    } else if (action === 'yield') {
      row.state = 'paused';
    } else if (action === 'resume') {
      row.state = 'waiting';
    }
    return { ...row };
  };
  /**
   * @param {string} authority_key
   * @param {string[]} [held_keys]
   */
  const acquire = (authority_key, held_keys) =>
    createLandingTurns(repo, host).acquire({
      repo,
      origin: 'origin',
      branch: 'main',
      base_sha,
      head_sha: '9'.repeat(40),
      pr_url: 'https://github.com/fixture/beads-ui/pull/1',
      bead_id: 'UI-1',
      active: () => true,
      authority_key,
      held_keys,
      refresh: async () => base_sha
    });
  const first = await acquire('approval-1');
  await first.release();
  const unheld = await acquire('approval-2').catch((error) => error);

  const next = await acquire('approval-3', ['approval-1']);

  expect(unheld).toMatchObject({ code: 'landing_authority_changed' });
  expect(next.token.request_id).toBe(first.token.request_id);
  expect(row).toMatchObject({ ticket: 7, attempts: 0, attempt_limit: 1 });
  await next.release();
  await expect(acquire('approval-1')).rejects.toMatchObject({
    code: 'landing_authority_changed'
  });
});

describe('a merge command whose outcome is unknown (UI-yvny §4)', () => {
  const HEAD = '9'.repeat(40);
  const PR_URL = 'https://github.com/fixture/beads-ui/pull/1';
  const MINUTE = 60_000;
  const SENT_AT = 1000;
  const DEADLINE = SENT_AT + 30 * MINUTE;
  /** GitHub's answer for an open PR nothing will merge later. */
  const UNRESERVED = {
    url: PR_URL,
    state: 'OPEN',
    head_sha: HEAD,
    in_merge_queue: false,
    auto_merge: false
  };

  /**
   * A merge command written on a landing turn that then answered nothing the
   * Worker can classify. The host stands in memory; the turn and the queue file
   * are real, so `restart` reads both back from disk.
   *
   * @param {{ send?: Record<string, unknown>|null, sending?: boolean }} [options]
   */
  async function sent({ send = {}, sending = true } = {}) {
    const { repo, base_sha } = repository();
    /** @type {any} */
    const row = {
      state: 'waiting',
      reason: null,
      ticket: 7,
      fence: 0,
      generation: 1,
      attempts: 0,
      attempt_limit: 1,
      child_live: false,
      priority: 'pr'
    };
    const host = createVerificationQueue(home);
    host.supports = async () => true;
    host.call = async (action, request) => {
      if (action === 'submit' && !row.candidate) {
        row.candidate = request.candidate;
        row.base_sha = request.base_sha;
      } else if (action === 'claim') {
        row.state = 'held';
        row.fence++;
      } else if (action === 'begin-write') {
        row.state = 'writing';
        row.write_sha = request.write_sha;
        row.attempts++;
      } else if (action === 'observe') {
        if (row.state !== 'writing') {
          throw new Error('not writing');
        }
        if (request.observation === 'absent') {
          row.state = 'paused';
          row.reason = 'not_landed';
        }
      }
      return { ...row };
    };
    const clock = { now: () => SENT_AT, sleep: async () => {} };
    const world = {
      now: SENT_AT,
      pr: /** @type {any} */ ({
        number: 1,
        url: PR_URL,
        state: 'OPEN',
        head_sha: HEAD,
        base_ref: 'main',
        is_draft: false
      }),
      /** @type {any} */
      detail: null,
      /** @type {any} */
      reservation: { state: 'ok', data: UNRESERVED },
      /** @type {any} */
      command: { ok: true, alive: false, started_at: null }
    };
    const open = () =>
      createQueueStore({
        filePathFor: () => path.join(home, 'queue.json'),
        now: () => world.now
      });
    const turn = await createLandingTurns(repo, host, clock).acquire({
      repo,
      origin: 'origin',
      branch: 'main',
      base_sha,
      head_sha: HEAD,
      pr_url: PR_URL,
      bead_id: 'UI-1',
      active: () => true,
      authority_key: 'approval',
      refresh: async () => base_sha
    });
    await turn.begin();
    if (send) {
      open().recordMergeSend(repo, {
        request_id: 'request-1',
        bead_id: 'UI-1',
        pr_url: PR_URL,
        head_sha: HEAD,
        target_base: 'main',
        turn_id: turn.token.request_id,
        sent_at: SENT_AT,
        deadline_at: DEADLINE,
        process: null,
        exit: { at: SENT_AT, reason: 'merge_failed:unknown' },
        ...send
      });
    }
    if (sending) {
      turn.sending();
      await turn.observe('unknown');
    }
    /** @param {ReturnType<typeof open>} [store] */
    const observe = (store = open()) =>
      createSendConfirmation({
        workspace: repo,
        store,
        turns: createLandingTurns(repo, host, clock),
        now: () => world.now,
        inspect: () => world.command
      }).confirm({
        bead_id: 'UI-1',
        pr: world.pr,
        number: 1,
        read_at: world.now,
        gh: {
          prDetail: async () => world.detail ?? { state: 'ok', data: world.pr },
          mergeReservation: async () => world.reservation
        }
      });
    return {
      repo,
      host,
      row,
      world,
      open,
      observe,
      sendOf: () => open().snapshot(repo).merge_sends?.[PR_URL]
    };
  }

  test('gives the turn back once the PR reads draft after the command ended', async () => {
    const h = await sent();
    h.world.pr.is_draft = true;

    const outcome = await h.observe();

    expect(outcome.state).toBe('not_landed');
    expect(h.row).toMatchObject({ state: 'paused', reason: 'not_landed' });
    expect(h.sendOf()).toBeUndefined();
  });

  test('keeps the turn while the command outlives its server and gives it back once it ended', async () => {
    const h = await sent({
      send: { exit: null, process: { pid: 4242, started_at: 500 } }
    });
    h.world.pr.is_draft = true;
    h.world.command = { ok: true, alive: true, started_at: 500 };

    await h.observe();
    const while_alive = [h.row.state, h.sendOf()?.wait];
    h.world.command = { ok: true, alive: false, started_at: null };
    await h.observe();

    expect(while_alive).toEqual(['writing', 'command_running']);
    expect(h.row.state).toBe('paused');
  });

  test('reads a recycled process number as an ended command', async () => {
    const h = await sent({
      send: { exit: null, process: { pid: 4242, started_at: 500 } }
    });
    h.world.pr.is_draft = true;
    h.world.command = { ok: true, alive: true, started_at: 900_000 };

    await h.observe();

    expect(h.row.state).toBe('paused');
  });

  test('gives the turn back after the deadline when GitHub reserves no merge', async () => {
    const h = await sent();
    h.world.now = DEADLINE;

    await h.observe();

    expect(h.row).toMatchObject({ state: 'paused', reason: 'not_landed' });
  });

  test.each([
    {
      name: 'before the deadline',
      wait: 'confirming',
      patch: { now: DEADLINE - 1 }
    },
    {
      name: 'while GitHub has the PR in its merge queue',
      wait: 'merge_reserved',
      patch: {
        reservation: {
          state: 'ok',
          data: { ...UNRESERVED, in_merge_queue: true }
        }
      }
    },
    {
      name: 'while GitHub will merge the PR by itself',
      wait: 'merge_reserved',
      patch: {
        reservation: { state: 'ok', data: { ...UNRESERVED, auto_merge: true } }
      }
    },
    {
      name: 'when the reservation cannot be read',
      wait: 'evidence_unreadable',
      patch: { reservation: { state: 'error', reason: 'gh_failed' } }
    },
    {
      name: 'when the process table cannot be read',
      wait: 'evidence_unreadable',
      patch: { command: { ok: false, reason: 'ps_failed' } },
      send: { exit: null, process: { pid: 4242, started_at: 500 } }
    },
    {
      name: 'when the PR cannot be read again after the command ended',
      wait: 'evidence_unreadable',
      patch: { detail: { state: 'error', reason: 'gh_failed' } },
      send: { exit: { at: DEADLINE + 1, reason: null } }
    },
    {
      name: 'when the PR is at another commit',
      wait: 'commit_changed',
      patch: {},
      pr: { head_sha: 'c'.repeat(40), is_draft: true }
    }
  ])('keeps the turn $name', async ({ wait, patch, send, pr }) => {
    const h = await sent({ send });
    Object.assign(h.world, { now: DEADLINE }, patch);
    Object.assign(h.world.pr, pr);

    const outcome = await h.observe();

    expect(outcome.state).toBe('open');
    expect(h.row.state).toBe('writing');
    expect(h.sendOf()?.wait).toBe(wait);
  });

  test('never gives back a turn an earlier version left without evidence', async () => {
    const h = await sent({ send: null });
    h.world.pr.is_draft = true;

    await h.observe();
    h.world.now = DEADLINE + 30 * MINUTE;
    await h.observe();

    expect(h.row.state).toBe('writing');
    expect(h.sendOf()).toMatchObject({
      wait: 'evidence_missing',
      deadline_at: DEADLINE
    });
  });

  test('keeps the evidence of a send whose PR was closed', async () => {
    const h = await sent();
    Object.assign(h.world, { now: DEADLINE });
    Object.assign(h.world.pr, { state: 'CLOSED' });

    const outcome = await h.observe();

    expect(outcome.state).toBe('not_open');
    expect(h.row.state).toBe('writing');
    expect(h.sendOf()).toMatchObject({
      wait: 'pr_closed',
      exit: { reason: 'merge_failed:unknown' }
    });
  });

  test('closes the send of a closed PR after a session settled its turn as not landed', async () => {
    const h = await sent();
    Object.assign(h.world.pr, { state: 'CLOSED' });
    Object.assign(h.row, { state: 'paused', reason: 'not_landed' });

    const outcome = await h.observe();

    expect(outcome.state).toBe('not_open');
    expect(h.sendOf()).toBeUndefined();
  });

  test('closes the send after a session settled its turn as not landed', async () => {
    const h = await sent({
      send: { exit: null, process: { pid: 4242, started_at: 500 } }
    });
    h.world.command = { ok: true, alive: true, started_at: 500 };
    Object.assign(h.row, { state: 'paused', reason: 'not_landed' });

    const outcome = await h.observe();

    expect(outcome.state).toBe('not_landed');
    expect(h.sendOf()).toBeUndefined();
  });

  test('finishes a settlement that stopped between the turn and the queue', async () => {
    const h = await sent();
    h.world.pr.is_draft = true;
    const interrupted = h.open();
    interrupted.settleUnlandedMerge = () => {
      throw new Error('stopped');
    };
    await h.observe(interrupted).catch(() => {});
    const after_stop = [h.row.state, h.sendOf() !== undefined];

    await h.observe();

    expect(after_stop).toEqual(['paused', true]);
    expect(h.sendOf()).toBeUndefined();
  });

  test('gives back a turn whose stopped server never sent the command', async () => {
    const h = await sent({ send: { exit: null }, sending: false });
    const file = path.join(h.host.directory, 'pr-' + digest([h.repo, PR_URL]));
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    savePrivate(file, { ...privateRecord(file), owner_pid: gone });

    await h.observe();

    expect(h.row).toMatchObject({ state: 'paused', reason: 'not_landed' });
    expect(h.sendOf()).toBeUndefined();
  });
});
