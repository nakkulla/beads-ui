import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { runShell } from '../bd.js';
import { createChannelNotices } from './channel-notices.js';
import { createDirectSessionNotices } from './direct-session-notices.js';
import { createNotifier } from './notify.js';
import { createQueueStore } from './queue-store.js';

/** @import {DeliveryScanRow} from './bd-metadata.js' */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const PR = 'https://github.com/o/r/pull/7';
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com'
};

/** @type {string} */
let root;
/** @type {string} */
let repo;
/** @type {number} */
let clock;
/** @type {boolean} */
let enabled;
/** @type {string[]} Every channel post, in order. */
let posts;
/** @type {{ state: 'ok', data: { state: string } }|{ state: 'error', reason: string }} */
let github;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-session-'));
  vi.stubEnv('XDG_STATE_HOME', path.join(root, 'state'));
  repo = path.join(root, 'proj');
  clock = Date.parse('2026-12-24T12:00:00Z');
  enabled = true;
  posts = [];
  github = { state: 'ok', data: { state: 'MERGED' } };
  return () => {
    vi.unstubAllEnvs();
    removeTempDir(root);
  };
});

/** @param {string[]} args */
function git(...args) {
  const date = new Date(clock).toISOString();
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  }).trim();
}

/** A checkout with two remotes, only one of them the upstream of `main`. */
function makeRepo() {
  fs.mkdirSync(repo);
  git('init', '--quiet', '--initial-branch=main');
  land('첫 커밋');
  for (const remote of ['origin', 'fork']) {
    git('remote', 'add', remote, path.join(root, `${remote}.git`));
    git('update-ref', `refs/remotes/${remote}/main`, 'HEAD');
  }
  git('config', 'branch.main.remote', 'origin');
  git('config', 'branch.main.merge', 'refs/heads/main');
}

/**
 * Commit and move `origin/main` onto it, as a push does.
 *
 * @param {string} title
 */
function land(title) {
  git('commit', '--quiet', '--allow-empty', '-m', title);
  const sha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', sha);
  return sha;
}

/** A server process: its memory is new, the state on disk is not. */
function serve() {
  const notices = createChannelNotices({ now: () => clock, log: () => {} });
  const store = createQueueStore();
  const scans = createDirectSessionNotices({
    workspace: repo,
    repo,
    store,
    notices,
    notify: createNotifier({
      getConfig: () => ({
        worker_notify: { enabled, cmd: ['discord', '--channel', 'worker'] }
      }),
      notices,
      spawnImpl: (_command, args) => {
        posts.push(String(args.at(-1)));
        return { on() {}, unref() {} };
      },
      log: () => {}
    }),
    gh: { forSlug: () => ({ prDetail: async () => github }) },
    gitRun: (args, options) =>
      runShell('git', args, { ...options, env: GIT_ENV }),
    mergeInFlight: () => false,
    now: () => clock,
    log: () => {}
  });
  return {
    store,
    /** @param {DeliveryScanRow[]} rows */
    async scan(...rows) {
      clock += MINUTE_MS;
      await scans.observe(rows);
    }
  };
}

/** A server whose scan of this repository began before the test's events. */
async function running() {
  const server = serve();
  await server.scan();
  clock += HOUR_MS;
  return server;
}

/**
 * @param {Partial<DeliveryScanRow>} [fields]
 * @param {Record<string, string>} [metadata]
 * @returns {DeliveryScanRow}
 */
function closed(fields = {}, metadata = {}) {
  return {
    bead_id: 'UI-1',
    status: 'closed',
    title: '창을 닫는다',
    close_reason: null,
    created_at: clock - 40 * DAY_MS,
    closed_at: clock,
    metadata: {
      route: 'quick_fix',
      session_ref: 'claude:s-1@host',
      ...metadata
    },
    followups: [],
    ...fields
  };
}

/** @param {Record<string, string>} [metadata] */
function resolved(metadata = {}) {
  return closed(
    { status: 'resolved', closed_at: null },
    { route: 'spec_backed', pr_url: PR, ...metadata }
  );
}

/**
 * Leave one Worker attempt of the issue on record.
 *
 * @param {ReturnType<typeof createQueueStore>} store
 * @param {Record<string, any>} patch
 */
function attempt(store, patch) {
  const attempt_id = `att-${Object.keys(store.snapshot(repo).attempts).length}`;
  store.appendAttempt(repo, {
    expected_revision: store.snapshot(repo).revision,
    attempt: { attempt_id, bead_id: 'UI-1', started_at: clock }
  });
  store.updateAttempt(repo, { attempt_id, patch });
  return attempt_id;
}

describe('direct session deliveries', () => {
  test('announces a submitted PR once with who ran it', async () => {
    const server = await running();

    await server.scan(resolved());
    await server.scan(resolved());

    expect(posts).toEqual([
      [
        '🤖 📬 PR 제출 — UI-1 창을 닫는다',
        PR,
        '리포: proj',
        '실행: 직접 세션 (claude)'
      ].join('\n')
    ]);
  });

  test('announces the merge of a PR the session merged and closed', async () => {
    const server = await running();
    await server.scan(resolved());

    await server.scan(closed({}, { pr_url: PR }));
    await server.scan(closed({}, { pr_url: PR }));

    expect(posts.slice(1)).toEqual([
      [
        '🤖 ✅ 머지 완료 — UI-1 창을 닫는다',
        PR,
        '리포: proj',
        '실행: 직접 세션 (claude)'
      ].join('\n')
    ]);
  });

  test('announces only the merge when the PR was never seen open', async () => {
    const server = await running();

    await server.scan(closed({}, { pr_url: PR }));

    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('머지 완료');
  });

  test.each([
    ['its receipt', '창 닫기를 고친다', 'exec_receipt'],
    ['its review', '창 닫기를 고친다', 'impl_review'],
    ['a commit title', '창 닫기를 고친다 (UI-9, UI-1)', null]
  ])('announces a landing found by %s', async (_name, title, receipt) => {
    makeRepo();
    const server = await running();
    const sha = land(title);
    land('다른 이슈를 고친다 (UI-12)');
    const issue = closed({}, receipt ? { [receipt]: `self@${sha}` } : {});

    await server.scan(issue);
    await server.scan(issue);

    expect(posts).toEqual([
      [
        '🤖 ✅ 착지 완료 — UI-1 창을 닫는다',
        `착지: ${sha}`,
        '리포: proj',
        '실행: 직접 세션 (claude)'
      ].join('\n')
    ]);
  });

  test('stays silent for a PR closed without a merge', async () => {
    github = { state: 'ok', data: { state: 'CLOSED' } };
    const server = await running();

    await server.scan(closed({}, { pr_url: PR }));

    expect(posts).toEqual([]);
  });

  test('names the follow-ups the scan found', async () => {
    const server = await running();

    await server.scan({
      ...resolved(),
      followups: [{ id: 'UI-5', title: '남은 일' }]
    });

    expect(posts[0].split('\n').slice(-2)).toEqual([
      '후속 Bead 1건',
      'UI-5 — 남은 일'
    ]);
  });

  test.each([2, 23.5])(
    'announces a landing whose commit shows up %s hours after the close',
    async (hours) => {
      makeRepo();
      const server = await running();
      const issue = closed();
      const closed_at = clock;
      await server.scan(issue);
      while (clock < closed_at + hours * HOUR_MS) {
        await server.scan(issue);
      }

      land('고친다 (UI-1)');
      while (clock < closed_at + DAY_MS) {
        await server.scan(issue);
      }

      expect(posts).toHaveLength(1);
    },
    30_000
  );

  test.each([
    'UI-2로 통합 — 같은 파일을 한 번에 고침',
    '사용자 지시로 취소: 더 필요하지 않음',
    'superseded: UI-2에 합침',
    '폐기: 다른 방법을 씀'
  ])('stays silent for "%s" with a commit', async (close_reason) => {
    makeRepo();
    const server = await running();
    const sha = land('절반을 고친다 (UI-1)');

    await server.scan(
      closed({ close_reason }, { exec_receipt: `main:quick_fix@${sha}` })
    );

    expect(posts).toEqual([]);
  });

  test('announces a landing whose close line says what it dropped', async () => {
    makeRepo();
    const server = await running();
    land('폐기 차단을 고친다 (UI-1)');

    await server.scan(
      closed({ close_reason: '수리의 폐기 차단 수정. main 반영과 배포 확인' })
    );

    expect(posts).toHaveLength(1);
  });

  test.each([
    ['a no-delta close', { close_reason: 'no-delta: 바꿀 것이 없음' }, {}],
    ['a spec_backed close', {}, { route: 'spec_backed' }]
  ])('stays silent for %s with a commit', async (_name, fields, metadata) => {
    makeRepo();
    const server = await running();
    land('설계를 더한다 (UI-1)');

    await server.scan(closed(fields, metadata));

    expect(posts).toEqual([]);
  });

  test('stays silent when only the close reason names a commit', async () => {
    makeRepo();
    const server = await running();
    const sha = land('같은 원인을 고친다 (UI-2)');

    await server.scan(closed({ close_reason: `UI-2가 고쳐 ${sha}로 닫음` }));

    expect(posts).toEqual([]);
  });
});

describe('direct session ownership', () => {
  test('leaves a PR the Worker holds in PR wait to the Worker', async () => {
    const server = await running();
    const attempt_id = attempt(server.store, { status: 'running' });
    server.store.moveToPrWait(repo, {
      bead_id: 'UI-1',
      attempt_id,
      patch: { status: 'done', finished_at: clock }
    });

    await server.scan(resolved());

    expect(posts).toEqual([]);
  });

  test('announces a session PR while the Worker reviews it', async () => {
    const server = await running();
    attempt(server.store, { status: 'running', kind: 'review_session' });

    await server.scan(resolved({ session_ref: '' }));

    expect(posts).toHaveLength(1);
  });

  test.each([
    ['it carries a session', { status: 'stopped' }, 'codex:s-2@host'],
    [
      'a person took it off the Worker',
      {
        status: 'paused',
        cause: 'withdrawn',
        withdrawn: { at: 1, from_status: 'paused', from_cause: null }
      },
      ''
    ]
  ])('announces a taken-over issue when %s', async (_name, last, ref) => {
    makeRepo();
    const server = await running();
    attempt(server.store, { finished_at: clock, ...last });
    land('고친다 (UI-1)');

    await server.scan(closed({}, { session_ref: ref }));

    expect(posts).toHaveLength(1);
  });
});

describe('direct session scan start', () => {
  test('announces nothing that was already there on the first scan', async () => {
    makeRepo();
    land('고친다 (UI-2)');
    const landed = closed({ bead_id: 'UI-2' });
    const server = serve();

    await server.scan(resolved(), landed);
    await server.scan(resolved(), landed);

    expect(posts).toEqual([]);
  });

  test('announces what ended while the server was down', async () => {
    makeRepo();
    await running();
    land('고친다 (UI-1)');
    const issue = closed();
    clock += HOUR_MS;

    await serve().scan(issue);

    expect(posts).toHaveLength(1);
  });

  test('announces nothing from the time notifications were off', async () => {
    makeRepo();
    const server = await running();
    enabled = false;
    await server.scan();
    land('고친다 (UI-2)');
    const landed = closed({ bead_id: 'UI-2' });
    await server.scan(resolved(), landed);

    enabled = true;
    await server.scan(resolved(), landed);
    await serve().scan(resolved(), landed);

    expect(posts).toEqual([]);
  });

  test.each([
    ['a PR announced on submission', true, 1],
    ['a PR open since the first scan', false, 0]
  ])('never repeats %s after 31 days', async (_name, started, expected) => {
    const server = started ? await running() : serve();
    // One scan only: the server stops before it lists the PR it just posted.
    await server.scan(resolved());
    clock += 31 * DAY_MS;
    // Its post writes the record, which drops every name out of use.
    const other = { ...resolved({ pr_url: `${PR}1` }), bead_id: 'UI-2' };

    await serve().scan(resolved(), other);
    await serve().scan(resolved(), other);

    expect(posts.filter((post) => post.includes(`${PR}\n`))).toHaveLength(
      expected
    );
  });
});
