/**
 * `worker-resolve-in-session` (UI-jw27 §4, UI-18a5 §3.2): the
 * `[세션에서 이어가기]` click.
 *
 * The launcher itself is mocked — `server/worker/resolve-session.test.js` owns
 * the tmux and fork behaviour. This file owns the ws contract: the payload
 * guard, the revision CAS ahead of every side effect, the refusal on a row with
 * no terminal failure, and the reply that carries the fallback reason rather
 * than folding it away.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { hubReply } from '../../test/session-hub.js';
import { createDirectionInquiry } from '../worker/direction-inquiry.js';
import { ATTEMPT_PANE_MARKER } from '../worker/hub-attempt.js';
import { createResolveSession } from '../worker/resolve-session.js';
import { createTmuxLauncher } from '../worker/tmux-launcher.js';
import { summarizeQueue } from './queue-summary.js';

vi.mock('../bd.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  kvGetJson: async () => ({ ok: true, value: {} })
}));

const WS = '/tmp/example/resolve-session-ws';
const BEAD = 'UI-jw27';

vi.mock('../registry-watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    getAvailableWorkspaces: () => [{ path: WS }]
  };
});

// The scheduler's session ownership judgment (UI-68r5 §3.4) is owned and
// tested by `scheduler.test.js`; here the click only has to obey its answer.
const owner_refusal = vi.hoisted(() => ({
  /** @type {string|null} */
  value: null
}));
vi.mock('../worker/attach.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    workerSessionOwnerRefusal: async () => owner_refusal.value
  };
});

const { setConnWorkspace } = await import('./context.js');
const { TAKEOVER_SETTLE_MS } =
  await import('../worker/external-wait/takeover.js');
const {
  EXTERNAL_RESUME_PANE_MARKER,
  INQUIRY_PANE_MARKER,
  RESOLVE_PANE_MARKER,
  SESSION_LANE_PANE_MARKER
} = await import('../worker/tmux-launcher.js');
const { getWorkerRuntime } = await import('../worker/runtime.js');
const handlers = await import('./worker-handlers.js');

/** @type {string} */
let tmp_state;
/** @type {any[]} */
let launches;
/** @type {any} */
let launch_result;
/** @type {any} */
let original_resolve_session;
/** @type {any[]} */
let repo_launches;

/**
 * @returns {any}
 */
function fakeSocket() {
  return {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      this.sent.push(String(msg));
    }
  };
}

/**
 * @param {Record<string, unknown>} payload
 */
async function click(payload) {
  const sock = fakeSocket();
  setConnWorkspace(sock, { root_dir: WS, db_path: '' });
  await handlers.handleWorkerResolveInSession(sock, {
    id: 'r1',
    type: 'worker-resolve-in-session',
    payload
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return JSON.parse(/** @type {string[]} */ (sock.sent).at(-1) || 'null');
}

/**
 * @returns {number}
 */
function revision() {
  return getWorkerRuntime().queueStore.snapshot(WS).revision;
}

/**
 * Put one stopped post-merge cleanup on the bead, which is the cheapest of the
 * three failure kinds to write and the one the timeline row is built from.
 */
function recordCleanupStop() {
  getWorkerRuntime().queueStore.recordCleanupFailure(WS, {
    bead_id: BEAD,
    step: 'branch_cleanup',
    reason: 'local_branch_delete_failed'
  });
}

/**
 * Record a failed deploy operation after a failed implementation attempt.
 *
 * @param {string} [operation_id]
 * @param {'repair'|'fatal'} [disposition]
 */
function recordDeployFailure(
  operation_id = 'op-deploy',
  disposition = 'repair'
) {
  const store = getWorkerRuntime().queueStore;
  store.appendAttempt(WS, {
    expected_revision: revision(),
    attempt: {
      attempt_id: 'a-deploy',
      bead_id: BEAD,
      status: 'failed',
      cause: 'quickfix_landing_failed'
    }
  });
  store.ensureRepoOperation(WS, {
    operation_id,
    attempt_id: `${operation_id}:1`,
    repo_id: WS,
    kind: 'deploy',
    subjects: [{ bead_id: BEAD, merged_sha: 'a'.repeat(40) }],
    effective_base_sha: 'b'.repeat(40),
    target_base: 'main',
    target_sha: 'a'.repeat(40),
    script_mode: '100755',
    script_blob_sha: 'c'.repeat(40)
  });
  store.startRepoOperation(WS, {
    operation_id,
    attempt_id: `${operation_id}:1`,
    process_identity: { pid: 123, pgid: 123, started_at: 1 },
    log_path: '/tmp/deploy.log'
  });
  store.settleRepoOperation(WS, {
    operation_id,
    attempt_id: `${operation_id}:1`,
    exit_code: 2,
    signal: null,
    failure: {
      code: 'script_failed',
      summary: 'deploy verification failed',
      fingerprint: 'deploy-failure',
      detail: '',
      interrupted: false
    }
  });
  store.recordRepoOperationRecovery(WS, {
    operation_id,
    recovery: {
      classification: 'verification_failure',
      disposition,
      reason: null,
      code_defect: false,
      prover: null,
      handoff: null
    }
  });
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-resolve-session-'));
  process.env.XDG_STATE_HOME = tmp_state;
  launches = [];
  repo_launches = [];
  launch_result = {
    launched: true,
    session: 'launched',
    reason: null,
    mode: 'fork',
    fallback_reason: null,
    session_id: 'abc',
    command: "claude --resume 'abc' --fork-session",
    bridge_active: true,
    tmux_session: 'bdui-inquiry',
    tmux_window: `resolve-${BEAD}`
  };
  handlers.__resetWorkerQueueForTest();
  const runtime = getWorkerRuntime();
  original_resolve_session = runtime.resolveSession;
  runtime.resolveSession = {
    /** @param {any} input */
    resolve: async (input) => {
      launches.push(input);
      return launch_result;
    },
    /** @param {any} input */
    resolveRepoOperation: async (input) => {
      repo_launches.push(input);
      return launch_result;
    }
  };
  // A cleanup stop describes a `pr_wait` member (UI-a9ky), so the row sits
  // there rather than in the waiting lane.
  runtime.queueStore.appendAttempt(WS, {
    expected_revision: revision(),
    attempt: { attempt_id: 'a-jw27', bead_id: BEAD }
  });
  runtime.queueStore.moveToPrWait(WS, {
    bead_id: BEAD,
    attempt_id: 'a-jw27',
    patch: { status: 'done' }
  });
});

afterEach(() => {
  owner_refusal.value = null;
  delete process.env.XDG_STATE_HOME;
  getWorkerRuntime().resolveSession = original_resolve_session;
  handlers.__resetWorkerQueueForTest();
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

describe('worker-resolve-in-session (UI-jw27 §4)', () => {
  test('refuses a payload with no bead_id', async () => {
    const reply = await click({ expected_revision: revision() });

    expect([reply.ok, reply.error?.code, launches]).toEqual([
      false,
      'bad_request',
      []
    ]);
  });

  test('launches nothing on a stale revision click', async () => {
    recordCleanupStop();

    const reply = await click({ bead_id: BEAD, expected_revision: 0 });

    expect(reply.payload).toMatchObject({ conflict: true, launched: false });
    expect(launches).toEqual([]);
  });

  test.each(['session_owned', 'session_owner_unobservable'])(
    'refuses [세션에서 이어가기] with %s while a newer session may own the bead',
    async (reason) => {
      recordDeployFailure();
      owner_refusal.value = reason;

      const reply = await click({
        bead_id: BEAD,
        expected_revision: revision()
      });

      expect([reply.payload, launches]).toEqual([
        expect.objectContaining({
          launched: false,
          session: 'not_launched',
          reason
        }),
        []
      ]);
    }
  );

  test('launches nothing when the row carries no terminal failure', async () => {
    const reply = await click({
      bead_id: BEAD,
      expected_revision: revision()
    });

    expect(reply.payload).toMatchObject({
      launched: false,
      conflict: false,
      reason: 'no_terminal_failure'
    });
    expect(launches).toEqual([]);
  });

  test('hands the launcher the failure the row was refused for', async () => {
    recordCleanupStop();

    await click({ bead_id: BEAD, expected_revision: revision() });

    expect(launches).toEqual([
      {
        workspace: WS,
        repo: WS,
        bead_id: BEAD,
        attempt: expect.objectContaining({
          attempt_id: 'a-jw27',
          bead_id: BEAD
        }),
        failure: {
          failure_class: '정리 중단',
          reason: 'local_branch_delete_failed',
          stage: 'branch_cleanup',
          detail: null,
          log_path: null
        }
      }
    ]);
  });

  test('opens the failure conversation for a failed deploy operation', async () => {
    recordDeployFailure();
    expect(
      getWorkerRuntime().queueStore.snapshot(WS).repo_operations['op-deploy']
    ).toMatchObject({
      state: 'failed',
      log_path: '/tmp/deploy.log',
      recovery: { disposition: 'repair', code_defect: false }
    });

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(launches).toEqual([
      expect.objectContaining({
        bead_id: BEAD,
        attempt: expect.objectContaining({
          attempt_id: 'a-deploy',
          status: 'failed'
        }),
        failure: {
          failure_class: '배포 실패',
          reason: 'script_failed',
          stage: 'repo_operations',
          detail: 'deploy verification failed',
          log_path: '/tmp/deploy.log',
          fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/)
        }
      })
    ]);
    expect(reply.payload).toMatchObject({
      launched: true,
      row: 'failure',
      failure_class: '배포 실패'
    });
  });

  test('refuses a superseded failed deploy operation', async () => {
    recordDeployFailure();
    getWorkerRuntime().queueStore.supersedeRepoOperation(WS, {
      operation_id: 'op-deploy',
      successor_id: 'op-successor'
    });

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(reply.payload).toMatchObject({
      launched: false,
      reason: 'no_terminal_failure'
    });
    expect(launches).toEqual([]);
  });

  test('refuses a dismissed failed deploy operation', async () => {
    recordDeployFailure();
    getWorkerRuntime().queueStore.dismissRepoOperation(WS, {
      operation_id: 'op-deploy'
    });

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(reply.payload).toMatchObject({
      launched: false,
      reason: 'no_terminal_failure'
    });
    expect(launches).toEqual([]);
  });

  test('skips an earlier failed deploy operation without a recovery row', async () => {
    recordDeployFailure('op-earlier', 'fatal');
    recordDeployFailure();

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(reply.payload).toMatchObject({
      launched: true,
      row: 'failure',
      failure_class: '배포 실패'
    });
    expect(launches).toHaveLength(1);
  });

  test('replies with the forked resume command', async () => {
    recordCleanupStop();

    const reply = await click({
      bead_id: BEAD,
      expected_revision: revision()
    });

    expect(reply.payload).toMatchObject({
      launched: true,
      mode: 'fork',
      command: "claude --resume 'abc' --fork-session",
      fallback_reason: null,
      failure_class: '정리 중단'
    });
  });

  test('returns the recorded fork source in the response', async () => {
    recordCleanupStop();
    launch_result.source = 'attempt';

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(reply.payload.source).toBe('attempt');
  });

  test('carries the fallback reason of a fresh session into the reply', async () => {
    recordCleanupStop();
    launch_result = {
      ...launch_result,
      mode: 'fresh',
      fallback_reason: 'not_local',
      session_id: null,
      command: 'claude'
    };

    const reply = await click({
      bead_id: BEAD,
      expected_revision: revision()
    });

    expect(reply.payload).toMatchObject({
      launched: true,
      mode: 'fresh',
      fallback_reason: 'not_local'
    });
  });

  test('reports a launch that did not happen', async () => {
    recordCleanupStop();
    launch_result = {
      ...launch_result,
      launched: false,
      session: 'not_launched',
      reason: 'tmux_unavailable'
    };

    const reply = await click({
      bead_id: BEAD,
      expected_revision: revision()
    });

    expect(reply.payload).toMatchObject({
      launched: false,
      conflict: false,
      reason: 'tmux_unavailable'
    });
  });

  test('replies with the queue readback the click was decided against', async () => {
    recordCleanupStop();

    const reply = await click({
      bead_id: BEAD,
      expected_revision: revision()
    });

    expect(reply.payload.queue.revision).toBe(revision());
  });

  describe('a verify-failure hold row (UI-nqbx §4.2)', () => {
    const HEAD = 'a'.repeat(40);
    const BASE = 'b'.repeat(40);
    const PR_URL = 'https://github.com/o/r/pull/1';

    /**
     * Hold the row on its own retried `script_failed` verify, written into
     * the queue file the store reloads.
     */
    function recordVerifyHold() {
      const store = getWorkerRuntime().queueStore;
      store.toggleAutoMerge(WS, { expected_revision: revision(), on: true });
      const file = /** @type {string} */ (
        fs
          .readdirSync(tmp_state, { recursive: true, encoding: 'utf8' })
          .map((name) => path.join(tmp_state, name))
          .find((name) => path.basename(name) === 'queue.json')
      );
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.completion_intents = {
        [BEAD]: {
          target_base: 'main',
          phase: 'holding',
          subject: {
            role: 'root',
            bead_id: BEAD,
            pr_url: PR_URL,
            head_sha: HEAD,
            base_sha: BASE,
            merged_sha: null
          },
          active_op: null,
          terminal_reason: null,
          auto_resolution: null,
          hold: {
            class: 'pre_merge_hold',
            cause: 'verify_failure',
            reason: 'script_failed',
            summary: null,
            operation_id: 'verify-one',
            log_path: null,
            head_sha: HEAD,
            base_sha: BASE,
            at: 20,
            comment_at: 20
          }
        }
      };
      raw.repo_operations = {
        'verify-one': {
          schema: 1,
          repo_id: WS,
          kind: 'verify',
          subjects: [{ bead_id: BEAD, merged_sha: HEAD }],
          effective_base_sha: BASE,
          target_base: 'main',
          target_sha: HEAD,
          script_mode: '100755',
          script_blob_sha: 'd'.repeat(40),
          state: 'failed',
          attempt_id: 'verify-one:1',
          failure: {
            code: 'script_failed',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          retry: {
            first_failure: null,
            first_fingerprint: null,
            first_failed_at: null,
            consumed_key: ['verify-one:1', HEAD, 'blob'],
            absorbed: null,
            outcome: 'consumed',
            blocked_reason: null
          }
        }
      };
      fs.writeFileSync(file, JSON.stringify(raw));
      store.__clearCacheForTest();
    }

    test('pins the held PR and head on the conversation the click opens', async () => {
      recordVerifyHold();

      await click({ bead_id: BEAD, expected_revision: revision() });

      expect(launches).toEqual([
        expect.objectContaining({
          verify_hold: { pr_url: PR_URL, head_sha: HEAD }
        })
      ]);
    });

    test('marks the clicked conversation as able to join the pre-merge wait', async () => {
      recordVerifyHold();

      await click({ bead_id: BEAD, expected_revision: revision() });

      expect(launches[0]?.failure).toMatchObject({
        failure_class: '머지 전 검증 실패',
        pre_merge_wait: true
      });
    });
  });
});

describe('worker-resolve-in-session picks the launcher by row (UI-18a5 §3.2)', () => {
  /** @type {any} */
  let original_inquiry;
  /** @type {any} */
  let original_external_wait;
  /** @type {any} */
  let original_external_store;
  /** @type {any[]} */
  let inquiry_launches;
  /** @type {any[]} */
  let session_resumes;
  /** @type {any} */
  let completing;

  beforeEach(() => {
    const runtime = getWorkerRuntime();
    original_inquiry = runtime.directionInquiry;
    original_external_wait = runtime.externalWait;
    original_external_store = runtime.externalWaitStore;
    inquiry_launches = [];
    session_resumes = [];
    completing = null;
    runtime.directionInquiry = /** @type {any} */ ({
      /** @param {any} input */
      launchForClick: async (input) => {
        inquiry_launches.push(input);
        return { launched: true, session: 'launched', mode: 'resume' };
      }
    });
    runtime.externalWaitStore = /** @type {any} */ ({
      ...original_external_store,
      findByBead: () => completing
    });
    runtime.externalWait = /** @type {any} */ ({
      ...original_external_wait,
      /**
       * @param {string} workspace
       * @param {string} wait_id
       * @param {string} mode
       */
      resume: async (workspace, wait_id, mode) => {
        session_resumes.push({ workspace, wait_id, mode });
        return {
          ok: true,
          mode: 'session',
          session: 'not_launched',
          reason: 'owner_alive',
          command: "claude --resume 'user-session'",
          owner_tmux: 'dev:3',
          placement: null,
          tmux_session: null,
          tmux_window: null,
          pane_id: null,
          bridge_active: false
        };
      }
    });
  });

  afterEach(() => {
    const runtime = getWorkerRuntime();
    runtime.directionInquiry = original_inquiry;
    runtime.externalWait = original_external_wait;
    runtime.externalWaitStore = original_external_store;
  });

  test('returns an unavailable inquiry precheck without recording or broadcasting a click', async () => {
    const runtime = getWorkerRuntime();
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: revision(),
      attempt: {
        attempt_id: 'park-review',
        bead_id: BEAD,
        status: 'paused',
        repo: WS
      }
    });
    runtime.directionInquiry = createDirectionInquiry({
      getConfig: () => ({}),
      notifier: {},
      bd: { readIssue: async () => null },
      runSessionHub: async () => hubReply({ found: false })
    });
    const before = runtime.queueStore.snapshot(WS);
    const refresh = vi.fn();
    const unsubscribe = handlers.onWorkerSnapshotRefresh(refresh);

    try {
      const result = await click({
        bead_id: BEAD,
        expected_revision: revision(),
        precheck: true
      });
      expect(result.payload).toMatchObject({
        launched: false,
        reason: 'bd_unavailable'
      });
    } finally {
      unsubscribe();
    }

    expect(refresh).not.toHaveBeenCalled();
    expect(runtime.queueStore.snapshot(WS)).toEqual(before);
  });

  test.each(['stop', 'paused'])(
    'checks a %s row against its actual resume or fresh target',
    async (row) => {
      const runtime = getWorkerRuntime();
      const attempt = {
        attempt_id: 'review-attempt',
        bead_id: BEAD,
        repo: WS,
        status: row === 'stop' ? 'waiting' : 'paused',
        cause_detail:
          row === 'stop' ? { recovery: { reason: 'authority' } } : undefined,
        session_id: 'source',
        runner: 'claude'
      };
      runtime.queueStore.appendAttempt(WS, {
        expected_revision: revision(),
        attempt
      });
      const before = runtime.queueStore.snapshot(WS);
      let present = true;
      const runSessionHub = vi.fn(async (/** @type {string[]} */ args) =>
        args[0] === 'find'
          ? hubReply({ found: false })
          : hubReply({ code: 'unexpected_command' }, 1)
      );
      runtime.directionInquiry = createDirectionInquiry({
        getConfig: () => ({}),
        notifier: {},
        bd: { readIssue: async () => ({ id: BEAD }) },
        runSessionHub,
        readAttempt: async () => attempt,
        existsSync: () => present,
        sessionRefOptions: {
          home_dir: WS,
          hostname: 'host',
          fs: {
            readdirSync: () => ['project'],
            statSync: () => ({ mtimeMs: 1 })
          }
        }
      });

      const resumed = await click({
        bead_id: BEAD,
        expected_revision: revision(),
        precheck: true
      });
      present = false;
      const changed = await click({
        bead_id: BEAD,
        expected_revision: revision(),
        review_target: resumed.payload.review_target
      });

      expect(resumed.payload).toMatchObject({
        launched: false,
        review_target: { mode: 'resume', session_id: 'source' },
        review_stages: {}
      });
      expect(changed.payload).toMatchObject({
        launched: false,
        review_target: { mode: 'fresh', session_id: null },
        review_stages: { spec: '', plan: '' }
      });
      expect(
        runSessionHub.mock.calls.every(([args]) => args[0] === 'find')
      ).toBe(true);
      expect(runtime.queueStore.snapshot(WS)).toEqual(before);
      expect(runtime.directionInquiry.isInFlight(BEAD)).toBe(false);
    }
  );

  test('opens the same-session conversation for a recovery wait', async () => {
    getWorkerRuntime().queueStore.appendAttempt(WS, {
      expected_revision: revision(),
      attempt: {
        attempt_id: 'a-stop',
        bead_id: BEAD,
        status: 'waiting',
        cause_detail: { recovery: { reason: 'authority' } }
      }
    });

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(inquiry_launches).toHaveLength(1);
    expect(launches).toEqual([]);
    expect(reply.payload.row).toBe('stop');
  });

  test.each(['session_exited', 'runner_error'])(
    'restores %s as a tracked conversation with no job input',
    async (cause) => {
      const runtime = getWorkerRuntime();
      const { queueStore: store } = runtime;
      const attempt = {
        attempt_id: 'a-return',
        bead_id: BEAD,
        repo: WS,
        status: 'failed',
        cause,
        runner: 'claude',
        session_id: 'source',
        started_at: 20,
        finished_at: 42,
        ...(cause === 'session_exited'
          ? { exec: /** @type {const} */ ('session') }
          : {})
      };
      store.appendAttempt(WS, { expected_revision: revision(), attempt });
      const before = store.snapshot(WS);
      const commands = /** @type {string[][]} */ ([]);
      let open = false;
      const location = { pane_id: '%17', workspace: 'worker' };
      const runSessionHub = async (/** @type {string[]} */ args) => {
        commands.push(args);
        switch (args[0]) {
          case 'find':
            return hubReply({ found: open, ...location });
          case 'windows':
            return hubReply({
              windows: open
                ? [
                    {
                      ...location,
                      markers: { [INQUIRY_PANE_MARKER]: BEAD },
                      session_id: 'source',
                      runtime: 'claude',
                      cwd: WS + '/.worktrees/' + BEAD,
                      dead: false
                    }
                  ]
                : []
            });
          case 'open':
            open = true;
            return hubReply({ status: 'launched', ...location });
          case 'inspect':
            return hubReply({
              session_id: 'source',
              agent: 'claude',
              alive: open ? 'alive' : 'dead',
              ...location
            });
          case 'alive':
            return hubReply({ alive: open ? 'alive' : 'dead' });
          case 'focus':
            return hubReply({});
          default:
            throw new Error('unexpected command');
        }
      };
      runtime.directionInquiry = createDirectionInquiry({
        getConfig: () => ({}),
        notifier: {},
        store,
        runSessionHub,
        readAttempt: () => attempt,
        existsSync: () => true,
        resolveClaude: () => '/fake/claude',
        bd: {
          readIssue: async () => ({ id: BEAD, labels: ['worker-ineligible'] })
        },
        sessionRefOptions: {
          home_dir: tmp_state,
          hostname: 'host',
          fs: {
            readdirSync: () => ['project'],
            statSync: () => ({ mtimeMs: 1 })
          }
        }
      });
      const summary = summarizeQueue(handlers.decorateQueue(WS, before));

      const reply = await click({
        bead_id: BEAD,
        expected_revision: revision()
      });

      expect(summary.attempts['a-return']).toMatchObject({
        session_return: 'restore'
      });
      expect(reply.payload).toMatchObject({
        launched: true,
        mode: 'resume',
        row: 'restore'
      });
      expect(store.snapshot(WS).attempts).toEqual(before.attempts);
      expect(
        store.snapshot(WS).interactive_sessions[BEAD + ':inquiry']
      ).toMatchObject({
        attempt_id: 'a-return',
        session_id: 'source',
        mode: 'resume',
        state: 'live'
      });
      const opens = commands.filter(([op]) => op === 'open');
      expect(opens).toHaveLength(1);
      expect(opens[0].slice(opens[0].indexOf('--') + 1)).toEqual([
        '/fake/claude',
        '--resume',
        'source'
      ]);
      expect([launches, session_resumes]).toEqual([[], []]);
    }
  );

  test.each(['unknown', 'alive'])(
    'refuses to restore when the recorded runner is %s',
    async (alive) => {
      const runtime = getWorkerRuntime();
      const attempt = {
        attempt_id: 'a-closed',
        bead_id: BEAD,
        repo: WS,
        runner: 'claude',
        session_id: 'source',
        status: 'failed',
        started_at: 30
      };
      runtime.queueStore.appendAttempt(WS, {
        attempt,
        expected_revision: revision()
      });
      const runSessionHub = vi.fn(async (/** @type {string[]} */ args) =>
        args[0] === 'inspect'
          ? hubReply({ session_id: 'source', alive })
          : hubReply({ found: false, windows: [] })
      );
      runtime.directionInquiry = createDirectionInquiry({
        getConfig: () => ({}),
        notifier: {},
        store: runtime.queueStore,
        runSessionHub,
        readAttempt: () => attempt,
        bd: { readIssue: async () => ({ id: BEAD }) },
        existsSync: () => true,
        sessionRefOptions: {
          home_dir: tmp_state,
          fs: {
            readdirSync: () => ['project'],
            statSync: () => ({ mtimeMs: 1 })
          }
        }
      });

      const reply = await click({
        bead_id: BEAD,
        expected_revision: revision()
      });

      expect(reply.payload).toMatchObject({
        launched: false,
        reason: 'runner_liveness_unknown'
      });
      expect(
        runSessionHub.mock.calls.some(([args]) => args[0] === 'open')
      ).toBe(false);
    }
  );

  test('opens the paused conversation through the inquiry launcher (UI-6kj0)', async () => {
    getWorkerRuntime().queueStore.appendAttempt(WS, {
      expected_revision: revision(),
      attempt: {
        attempt_id: 'a-paused',
        bead_id: BEAD,
        repo: '/repo',
        status: 'paused'
      }
    });

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(inquiry_launches).toEqual([
      {
        workspace: WS,
        bead_id: BEAD,
        attempt_id: 'a-paused',
        repo: '/repo',
        awaiting_user: null,
        paused: true
      }
    ]);
    expect(launches).toEqual([]);
    expect(reply.payload).toMatchObject({
      row: 'paused',
      failure_class: '일시정지'
    });
  });

  test.each([
    ['a provider outage hold', { cause: 'provider_outage:outage' }],
    ['an account preempt hold', { cause: 'account_preempt:switch' }],
    ['a withdrawn run', { withdrawn: { at: 1, from_status: 'running' } }],
    ['a session lane run', { exec: 'session' }]
  ])('refuses %s as no terminal failure (UI-6kj0)', async (_label, over) => {
    /** @type {any} */
    const attempt = {
      attempt_id: 'a-paused',
      bead_id: BEAD,
      status: 'paused',
      ...over
    };
    getWorkerRuntime().queueStore.appendAttempt(WS, {
      expected_revision: revision(),
      attempt
    });

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(reply.payload).toMatchObject({ reason: 'no_terminal_failure' });
    expect(inquiry_launches).toEqual([]);
  });

  test('lets a failed cleanup win over the paused row (UI-6kj0)', async () => {
    getWorkerRuntime().queueStore.appendAttempt(WS, {
      expected_revision: revision(),
      attempt: { attempt_id: 'a-paused', bead_id: BEAD, status: 'paused' }
    });
    recordCleanupStop();

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(reply.payload.row).toBe('failure');
    expect(inquiry_launches).toEqual([]);
  });

  test('opens the failure conversation for a stopped cleanup', async () => {
    recordCleanupStop();

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(launches).toHaveLength(1);
    expect(inquiry_launches).toEqual([]);
    expect(reply.payload.row).toBe('failure');
  });

  test('accepts a session-owned completing wait and resumes its session', async () => {
    completing = {
      wait_id: 'w-0123456789ab',
      bead_id: BEAD,
      stage: 'completing',
      owner: { kind: 'session' }
    };

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(session_resumes).toEqual([
      { workspace: WS, wait_id: 'w-0123456789ab', mode: 'session' }
    ]);
    expect(launches).toEqual([]);
    expect(reply.payload).toMatchObject({
      row: 'external',
      mode: 'session',
      reason: 'owner_alive',
      command: "claude --resume 'user-session'",
      owner_tmux: 'dev:3'
    });
  });

  test("keeps a successor session's 외부 작업 완료 row clickable while it owns the failed bead", async () => {
    recordDeployFailure();
    owner_refusal.value = 'session_owned';
    completing = {
      wait_id: 'w-0123456789ab',
      bead_id: BEAD,
      stage: 'completing',
      owner: { kind: 'session' }
    };

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect([reply.payload.row, session_resumes.length]).toEqual([
      'external',
      1
    ]);
  });

  test('opens a resolve session for an unresolved takeover', async () => {
    const requested_at = new Date(
      Date.now() - TAKEOVER_SETTLE_MS - 60_000
    ).toISOString();
    completing = {
      wait_id: 'w-0123456789ab',
      bead_id: BEAD,
      stage: 'hold',
      owner: { kind: 'worker', attempt_id: 'a-jw27' },
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '249043',
          state: 'PENDING',
          takeover: { state: 'unknown', requested_at, cpus: 16, mem_gb: 64 }
        }
      ]
    };

    const service = getWorkerRuntime().resolveSession;
    const previous = service.resolve;
    service.resolve = createResolveSession({
      getConfig: () => ({}),
      bd: { readIssue: async () => ({}) }
    }).resolve;
    const checked = await click({
      bead_id: BEAD,
      expected_revision: revision(),
      precheck: true
    });
    expect(checked.payload).toMatchObject({
      launched: false,
      review_target: { mode: 'fresh' },
      review_stages: { spec: '', plan: '' }
    });
    service.resolve = previous;

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(launches).toHaveLength(1);
    expect(launches[0].failure).toMatchObject({
      failure_class: '확인 필요',
      reason: 'takeover_unresolved'
    });
    expect(launches[0].failure.detail).toContain('249043');
    expect(launches[0].failure.detail).toContain('wallace');
    expect(launches[0].failure.detail).toContain(requested_at);
    expect(session_resumes).toEqual([]);
    expect(reply.payload).toMatchObject({ row: 'takeover', launched: true });
  });

  test('keeps a takeover marker inside the settle window off the takeover row', async () => {
    completing = {
      wait_id: 'w-0123456789ab',
      bead_id: BEAD,
      stage: 'hold',
      owner: { kind: 'worker', attempt_id: 'a-jw27' },
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '249043',
          takeover: {
            state: 'pending',
            requested_at: new Date().toISOString(),
            cpus: 16,
            mem_gb: 64
          }
        }
      ]
    };

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(launches).toEqual([]);
    expect(reply.payload.reason).toBe('no_terminal_failure');
  });

  test('refuses a click while a handoff reservation holds the Bead', async () => {
    recordCleanupStop();
    getWorkerRuntime().queueStore.recordInteractiveSession(WS, {
      bead_id: BEAD,
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%4',
      tmux_session: 'dev',
      tmux_window: `resolve-${BEAD}`,
      launched_at: 10,
      state: 'exiting',
      conversation: {
        stop: '실패 정리 중단 · x',
        handoff: {
          line: '인계 · 다시',
          source: 'result_line',
          message_at: 1,
          reserved_at: 2
        }
      }
    });

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(reply.payload).toMatchObject({
      launched: false,
      reason: 'handoff_pending'
    });
    expect(launches).toEqual([]);
  });
});

describe('worker-resolve-in-session focuses a live conversation (UI-9w5l §3.5)', () => {
  /** @type {any} */
  let original_launcher;
  /** @type {any} */
  let original_inquiry;
  /** @type {any} */
  let original_external_wait;
  /** @type {any[]} */
  let focuses;
  /** @type {any} */
  let focus_outcome;
  /** @type {any[]} */
  let inquiry_launches;
  /** @type {any[]} */
  let session_resumes;

  beforeEach(() => {
    const runtime = getWorkerRuntime();
    original_launcher = runtime.interactiveLauncher;
    original_inquiry = runtime.directionInquiry;
    original_external_wait = runtime.externalWait;
    focuses = [];
    inquiry_launches = [];
    session_resumes = [];
    focus_outcome = null;
    runtime.interactiveLauncher = /** @type {any} */ ({
      ...original_launcher,
      readBridgeThreads: () => new Map(),
      /** @param {any} input */
      focusRunning: async (input) => {
        focuses.push(input);
        return { ok: true, outcome: focus_outcome };
      }
    });
    runtime.directionInquiry = /** @type {any} */ ({
      /** @param {any} input */
      launchForClick: async (input) => {
        inquiry_launches.push(input);
        return { launched: true, session: 'launched', mode: 'resume' };
      }
    });
    runtime.externalWait = /** @type {any} */ ({
      ...original_external_wait,
      /** @param {any[]} args */
      resume: async (...args) => {
        session_resumes.push(args);
        return { ok: true, session: 'launched' };
      }
    });
  });

  afterEach(() => {
    const runtime = getWorkerRuntime();
    runtime.interactiveLauncher = original_launcher;
    runtime.directionInquiry = original_inquiry;
    runtime.externalWait = original_external_wait;
  });

  test.each([
    'hub',
    'session',
    'ambiguous',
    'retry_wait',
    'paused',
    'waiting',
    'headless'
  ])('only focuses a uniquely bound Worker window for %s', async (kind) => {
    const runtime = getWorkerRuntime();
    const active = kind !== 'headless';
    const lane = kind === 'session';
    const attempt = {
      attempt_id: 'a-live',
      bead_id: BEAD,
      repo: WS,
      session_id: 'live-id',
      runner: 'codex',
      started_at: Date.now() - 200,
      finished_at: ['retry_wait', 'waiting', 'paused'].includes(kind)
        ? Date.now()
        : null,
      status: ['retry_wait', 'waiting', 'paused'].includes(kind)
        ? kind
        : 'running',
      ...(lane
        ? { exec: /** @type {const} */ ('session') }
        : active
          ? {
              transport: /** @type {const} */ ('hub'),
              hub_phase: /** @type {const} */ ('live')
            }
          : {}),
      interactive: {
        pane_id: '%5',
        tmux_session: 'worker',
        tmux_window: BEAD,
        mux: 'herdr'
      }
    };
    const marker = lane ? SESSION_LANE_PANE_MARKER : ATTEMPT_PANE_MARKER;
    const location = { pane_id: '%5', workspace: 'worker', mux: 'herdr' };
    const pane = {
      ...location,
      dead: false,
      runtime: 'codex',
      session_id: 'live-id',
      cwd: WS + '/.worktrees/' + BEAD,
      markers: { [marker]: lane ? BEAD : 'a-live' }
    };
    const runSessionHub = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'windows') {
        return hubReply({
          windows:
            kind === 'ambiguous' ? [pane, { ...pane, pane_id: '%6' }] : [pane]
        });
      }
      return hubReply({
        found: true,
        ...location,
        alive: 'alive',
        session_id: 'live-id',
        agent: 'codex'
      });
    });
    runtime.interactiveLauncher = createTmuxLauncher({ runSessionHub });
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: revision(),
      attempt
    });
    const before = runtime.queueStore.snapshot(WS);
    const summary = summarizeQueue(handlers.decorateQueue(WS, before));

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    const selected = active && kind !== 'ambiguous';
    expect(summary.attempts['a-live'].session_return).toBe(
      active ? 'focus' : undefined
    );
    expect(reply.payload.session).toBe(
      selected ? 'already_running' : 'not_launched'
    );
    expect(
      runSessionHub.mock.calls
        .map(([args]) => args[0])
        .filter((op) => ['focus', 'open', 'send', 'worker'].includes(op))
    ).toEqual(selected ? ['focus'] : []);
    expect(runtime.queueStore.snapshot(WS).attempts).toEqual(before.attempts);
    expect([inquiry_launches, session_resumes]).toEqual([[], []]);
  });

  /**
   * @param {'inquiry'|'resolve'|'external_resume'|'session_lane'} kind
   */
  function recordLiveConversation(kind) {
    getWorkerRuntime().queueStore.recordInteractiveSession(WS, {
      bead_id: BEAD,
      kind,
      provider: 'claude',
      pane_id: '%7',
      tmux_session: 'dev',
      tmux_window: `${kind}-${BEAD}`,
      launched_at: 10,
      state: 'live',
      turn_state: 'question'
    });
  }

  test('checks the live window without focusing it', async () => {
    recordLiveConversation('resolve');
    const launcher = getWorkerRuntime().interactiveLauncher;
    launcher.listPanes = vi.fn().mockResolvedValue({
      ok: true,
      rows: [{ key: BEAD, dead: '0', pane: '%7' }]
    });

    const result = await click({
      bead_id: BEAD,
      expected_revision: revision(),
      precheck: true
    });

    expect(result.payload).toMatchObject({
      launched: false,
      review_target: { mode: 'conversation', session_id: '%7' },
      review_stages: {}
    });
    expect([focuses, launches, inquiry_launches, session_resumes]).toEqual([
      [],
      [],
      [],
      []
    ]);
  });

  test('hold-reentry refuses a held window from a superseded attempt', async () => {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(WS, {
      expected_revision: revision(),
      attempt: {
        attempt_id: 'new',
        bead_id: BEAD,
        status: 'waiting',
        cause_detail: { recovery: { reason: 'authority' } }
      }
    });
    recordLiveConversation('inquiry');
    store.updateInteractiveSession(
      WS,
      BEAD + ':inquiry',
      /** @type {any} */ ({
        attempt_id: 'old',
        conversation: {
          stop: '멈춤 recovery:authority',
          result: { kind: 'hold', at: 22, line: '보류 · 이후' }
        }
      })
    );

    const result = await click({
      bead_id: BEAD,
      expected_revision: revision()
    });

    expect(result.payload.session).toBe('not_launched');
    expect([focuses, inquiry_launches]).toEqual([[], []]);
  });

  test.each([
    ['inquiry', INQUIRY_PANE_MARKER],
    ['resolve', RESOLVE_PANE_MARKER],
    ['external_resume', EXTERNAL_RESUME_PANE_MARKER],
    ['session_lane', SESSION_LANE_PANE_MARKER]
  ])(
    'focuses the live window of each conversation kind without launching (%s)',
    async (kind, marker) => {
      recordCleanupStop();
      recordLiveConversation(
        /** @type {'inquiry'|'resolve'|'external_resume'|'session_lane'} */ (
          kind
        )
      );
      focus_outcome = {
        session: 'already_running',
        placement: 'user',
        tmux_session: 'dev',
        tmux_window: `${kind}-${BEAD}`,
        pane_id: '%7'
      };
      const before = structuredClone(
        getWorkerRuntime().queueStore.snapshot(WS).interactive_sessions
      );
      const revision_before = revision();

      const reply = await click({
        bead_id: BEAD,
        expected_revision: revision_before
      });

      expect(focuses).toEqual([
        {
          marker,
          key: BEAD,
          tmux_session: 'dev',
          window_name: `${kind}-${BEAD}`,
          placement: 'user'
        }
      ]);
      expect(reply.payload).toMatchObject({
        launched: false,
        session: 'already_running',
        tmux_window: `${kind}-${BEAD}`
      });
      expect([launches, inquiry_launches, session_resumes]).toEqual([
        [],
        [],
        []
      ]);
      expect(
        getWorkerRuntime().queueStore.snapshot(WS).interactive_sessions
      ).toEqual(before);
      expect(revision()).toBe(revision_before);
    }
  );

  test('falls back to the row launcher when the live record has no window', async () => {
    recordCleanupStop();
    recordLiveConversation('resolve');
    focus_outcome = null;

    const reply = await click({ bead_id: BEAD, expected_revision: revision() });

    expect(focuses).toHaveLength(1);
    expect(launches).toHaveLength(1);
    expect(reply.payload.row).toBe('failure');
  });

  test.each(['inquiry', 'resolve', 'external_resume'])(
    'focuses the live window of a Bead with no failure row (%s)',
    async (kind) => {
      recordLiveConversation(
        /** @type {'inquiry'|'resolve'|'external_resume'} */ (kind)
      );
      focus_outcome = {
        session: 'already_running',
        placement: 'user',
        tmux_session: 'dev',
        tmux_window: `${kind}-${BEAD}`
      };
      const before = structuredClone(
        getWorkerRuntime().queueStore.snapshot(WS).interactive_sessions
      );
      const revision_before = revision();

      const reply = await click({
        bead_id: BEAD,
        expected_revision: revision_before
      });

      expect(focuses).toHaveLength(1);
      expect(reply.payload).toMatchObject({
        launched: false,
        session: 'already_running',
        row: 'conversation'
      });
      expect([launches, inquiry_launches, session_resumes]).toEqual([
        [],
        [],
        []
      ]);
      expect(
        getWorkerRuntime().queueStore.snapshot(WS).interactive_sessions
      ).toEqual(before);
      expect(revision()).toBe(revision_before);
    }
  );

  /**
   * Record a live conversation on the failed manual deploy row.
   */
  function recordLiveRepoOperationConversation() {
    getWorkerRuntime().queueStore.recordInteractiveSession(WS, {
      bead_id: 'repo-op:op-manual',
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%5',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-repo-op-op-manual',
      launched_at: 10,
      state: 'live',
      settled_at: null
    });
  }

  test('focuses the live repo-operation conversation without launching', async () => {
    recordManualDeployFailure();
    recordLiveRepoOperationConversation();
    focus_outcome = {
      session: 'already_running',
      placement: 'user',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-repo-op-op-manual'
    };
    const before = structuredClone(
      getWorkerRuntime().queueStore.snapshot(WS).interactive_sessions
    );
    const revision_before = revision();

    const reply = await click({
      operation_id: 'op-manual',
      expected_revision: revision_before
    });

    expect(focuses).toEqual([
      {
        marker: RESOLVE_PANE_MARKER,
        key: 'repo-op:op-manual',
        tmux_session: 'bdui-inquiry',
        window_name: 'resolve-repo-op-op-manual',
        placement: 'user'
      }
    ]);
    expect(reply.payload).toMatchObject({
      operation_id: 'op-manual',
      launched: false,
      session: 'already_running',
      row: 'conversation',
      tmux_window: 'resolve-repo-op-op-manual'
    });
    expect(repo_launches).toEqual([]);
    expect(
      getWorkerRuntime().queueStore.snapshot(WS).interactive_sessions
    ).toEqual(before);
    expect(revision()).toBe(revision_before);
  });

  test('falls back to the repo-operation launcher when the live record has no window', async () => {
    recordManualDeployFailure();
    recordLiveRepoOperationConversation();
    focus_outcome = null;

    const reply = await click({
      operation_id: 'op-manual',
      expected_revision: revision()
    });

    expect(focuses).toHaveLength(1);
    expect(repo_launches).toHaveLength(1);
    expect(reply.payload.row).toBe('failure');
  });
});

/**
 * Put one failed MANUAL deploy on the workspace — the Bead-less row the
 * drawer's `[세션에서 이어가기]` stands on (UI-jbl1 §3.3).
 *
 * @param {string} [operation_id]
 */
function recordManualDeployFailure(operation_id = 'op-manual') {
  const store = getWorkerRuntime().queueStore;
  store.ensureRepoOperation(WS, {
    operation_id,
    attempt_id: `${operation_id}:1`,
    repo_id: WS,
    kind: 'deploy',
    subjects: [{ bead_id: 'manual', merged_sha: 'a'.repeat(40) }],
    effective_base_sha: 'b'.repeat(40),
    target_base: 'main',
    target_sha: 'a'.repeat(40),
    script_mode: '100755',
    script_blob_sha: 'c'.repeat(40),
    source: 'manual',
    manual_run_id: 1
  });
  store.settleRepoOperation(WS, {
    operation_id,
    attempt_id: `${operation_id}:1`,
    exit_code: 2,
    signal: null,
    failure: {
      code: 'script_failed',
      fingerprint: 'f1',
      detail: '',
      interrupted: false
    }
  });
}

describe('worker-resolve-in-session repo-operation row (UI-jbl1 §3.3)', () => {
  test('opens only a matching held deployment as a read-only diagnosis', async () => {
    const store = getWorkerRuntime().queueStore;
    const identity = {
      operation_id: 'op-held',
      attempt_id: 'op-held:1',
      repo_id: WS,
      target_sha: 'a'.repeat(40)
    };
    store.ensureRepoOperation(WS, {
      ...identity,
      kind: 'deploy',
      subjects: [{ bead_id: BEAD, merged_sha: identity.target_sha }],
      effective_base_sha: identity.target_sha,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'b'.repeat(40),
      timeout_mode: 'progress',
      timeout_ms: 600000
    });
    store.startRepoOperation(WS, {
      ...identity,
      process_identity: { pid: 123, pgid: 123, started_at: 1 },
      log_path: '/tmp/deploy.log'
    });
    store.holdRepoOperation(WS, {
      ...identity,
      hold: 'deployment_unconfirmed',
      reason: 'timeout:aligned',
      exit_code: 124
    });
    const request = { ...identity, expected_revision: revision() };

    for (const patch of [
      { repo_id: WS + '-other' },
      { target_sha: 'c'.repeat(40) },
      { attempt_id: 'stale' },
      { expected_revision: 0 },
      { focus_only: 'resolve', focus_started: 1 }
    ]) {
      await click({ ...request, ...patch });
    }
    const reply = await click(request);

    expect(reply.payload).toMatchObject({
      launched: true,
      failure_class: '배포 결과 미확인'
    });
    expect(repo_launches).toEqual([
      expect.objectContaining({
        failure: expect.objectContaining({
          early_diagnosis: true,
          operation_id: identity.operation_id,
          target_sha: identity.target_sha
        })
      })
    ]);
    expect(store.snapshot(WS).repo_operations['op-held'].execution_hold).toBe(
      'deployment_unconfirmed'
    );
  });

  test('opens the manual deploy failure conversation by operation id', async () => {
    recordManualDeployFailure();

    const reply = await click({
      operation_id: 'op-manual',
      expected_revision: revision()
    });

    expect(launches).toEqual([]);
    expect(repo_launches).toEqual([
      expect.objectContaining({
        workspace: WS,
        repo: WS,
        operation_id: 'op-manual',
        failure: expect.objectContaining({
          failure_class: '수동 배포 실패',
          reason: 'script_failed',
          operation_id: 'op-manual'
        })
      })
    ]);
    expect(reply.payload).toMatchObject({
      operation_id: 'op-manual',
      launched: true,
      row: 'failure',
      failure_class: '수동 배포 실패'
    });
  });

  test('refuses an operation that is not a failed manual deploy', async () => {
    const reply = await click({
      operation_id: 'op-missing',
      expected_revision: revision()
    });

    expect(reply.payload).toMatchObject({
      launched: false,
      reason: 'no_terminal_failure'
    });
    expect(repo_launches).toEqual([]);
  });

  test('launches nothing on a stale revision click', async () => {
    recordManualDeployFailure();

    const reply = await click({
      operation_id: 'op-manual',
      expected_revision: 0
    });

    expect(reply.payload).toMatchObject({ conflict: true, launched: false });
    expect(repo_launches).toEqual([]);
  });

  test('projects the resolve material and the row conversation on the card', () => {
    recordManualDeployFailure();
    getWorkerRuntime().queueStore.recordInteractiveSession(WS, {
      bead_id: 'repo-op:op-manual',
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%5',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-repo-op-op-manual',
      launched_at: 10,
      state: 'live',
      settled_at: null
    });

    const decorated = /** @type {any} */ (
      handlers.decorateQueue(
        WS,
        /** @type {any} */ (getWorkerRuntime().queueStore.snapshot(WS))
      )
    );

    const card = decorated.repo_operations.find(
      (/** @type {any} */ entry) => entry.operation_id === 'op-manual'
    );
    expect(card.resolve).toMatchObject({
      terminal_failure: true,
      interactive_sessions: [
        expect.objectContaining({
          key: 'repo-op:op-manual:resolve',
          state: 'live',
          closing: false,
          tmux_window: 'resolve-repo-op-op-manual'
        })
      ]
    });
  });
});
