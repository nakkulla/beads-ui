/**
 * Test fixture for the force exits: one queue file in its own directory, a
 * store on it, and a handler. `restart` builds a second store on the same
 * file, which is what a server restart reads back; the cached one would pass
 * a test whose field the loader drops.
 *
 * @import { ForceTarget } from './records.js'
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBeadTimeline } from '../bead-timeline.js';
import { createHistoryFeed } from '../history-feed.js';
import { createProviderHoldStore } from '../provider-holds.js';
import { createQueueStore } from '../queue-store.js';
import { createForceHandler } from './handler.js';

export const WS = '/tmp/example-workspace/force';
export const SESSION = {
  kind: 'session',
  session_ref: 'claude:person-session@host'
};
export const CLICK = { kind: 'click' };

/**
 * Remove a fixture's folder, also while a late write still lands in it. The
 * fixtures ship with the package and `test/` does not, so they cannot use the
 * helper the tests have.
 *
 * @param {string} dir
 */
export function removeFixtureDir(dir) {
  fs.rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100
  });
}

/**
 * @param {{ queue?: Record<string, unknown>, attachment?: (store: any) => any, runtime?: any, ports?: any, now?: () => number }} [options]
 */
export function createForceFixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-force-'));
  const file = path.join(dir, 'queue.json');
  let clock = 1_000_000;
  const now = options.now ?? (() => (clock += 1));
  if (options.queue) {
    fs.writeFileSync(file, JSON.stringify(options.queue));
  }
  let request_seq = 0;

  function start() {
    const store = createQueueStore({
      filePathFor: () => file,
      now,
      providerHolds: createProviderHoldStore({
        filePath: () => path.join(dir, 'provider-holds.json'),
        now
      })
    });
    store.load(WS);
    const history = createHistoryFeed({
      workspace_root: WS,
      now,
      timeline: createBeadTimeline({ workspace_root: WS, now }),
      snapshot: () => store.snapshot(WS)
    });
    store.useTimeline(WS, history.timeline);
    const att = options.attachment?.(store) ?? null;
    const handler = createForceHandler({
      workspace: WS,
      store,
      now,
      attachment: () => att,
      runtime: () => options.runtime ?? null,
      ports: () => options.ports ?? {}
    });
    /**
     * Send one request as a person's session, with a fresh id unless one is
     * given.
     *
     * @param {ForceTarget} target
     * @param {string} action
     * @param {Record<string, unknown>} [extra]
     * @returns {Promise<any>}
     */
    const force = (target, action, extra = {}) =>
      handler.request(
        {
          request_id: `request-${String((request_seq += 1)).padStart(4, '0')}`,
          target,
          action,
          actor: SESSION,
          reason: '시험',
          ...extra
        },
        'rest'
      );
    return {
      store,
      handler,
      history,
      att,
      force,
      queue: () => store.snapshot(WS)
    };
  }

  return {
    dir,
    file,
    ...start(),
    restart: start,
    dispose: () => removeFixtureDir(dir)
  };
}

/**
 * One attempt record as `queue.json` holds it.
 *
 * @param {Record<string, unknown> & { attempt_id: string, bead_id: string }} fields
 */
export function attemptRecord(fields) {
  return {
    status: 'running',
    kind: 'implementation',
    runner: 'claude',
    repo: '/repo',
    started_at: 100,
    ...fields
  };
}

/**
 * One interactive window record as `queue.json` holds it.
 *
 * @param {Record<string, unknown> & { bead_id: string }} fields
 */
export function conversationRecord(fields) {
  return {
    kind: 'resolve',
    provider: 'claude',
    session_id: 'conversation-session',
    session_id_source: 'launch',
    mode: 'fork',
    source: 'attempt',
    attempt_id: null,
    tmux_session: 'main',
    tmux_window: 'resolve',
    pane_id: '%1',
    cwd: '/repo',
    launched_at: 100,
    settled_at: null,
    settled_by: null,
    state: 'live',
    ...fields
  };
}

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const SHA_C = 'c'.repeat(40);

/**
 * One repository operation as `queue.json` holds it.
 *
 * @param {Record<string, unknown>} fields
 */
export function operationRecord(fields = {}) {
  return {
    schema: 1,
    repo_id: '/repo',
    kind: 'deploy',
    subjects: [{ bead_id: 'UI-1', merged_sha: SHA_A }],
    effective_base_sha: SHA_B,
    target_base: 'main',
    target_sha: SHA_A,
    target_tree: null,
    verify_head_sha: null,
    verify_head_shas: [],
    deploy_worktree: null,
    script_object_type: 'blob',
    script_path: 'repo-ops/script/deploy',
    script_mode: '100755',
    script_blob_sha: SHA_C,
    state: 'queued',
    attempt_id: 'operation-attempt-1',
    requested_at: 100,
    started_at: null,
    finished_at: null,
    process_identity: null,
    log_path: null,
    log_digest: null,
    exit_code: null,
    signal: null,
    failure: null,
    retry: null,
    superseded_by: null,
    source: 'automatic',
    manual_run_id: null,
    dismissed: null,
    ...fields
  };
}
