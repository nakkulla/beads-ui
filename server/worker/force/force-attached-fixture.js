/**
 * Test fixture for the exits that need the Worker's own parts: a real
 * attachment (scheduler, discard coordinator, PR actions, repository
 * operations) over a queue file, with fakes only at the edges — `bd`, `gh`,
 * git, tmux, the runner that would spawn a session, and the process table.
 *
 * @import { ForceTarget } from './records.js'
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { createAccountCatalog } from '../account-catalog.js';
import { createWorkerAttachment, haltGateOf } from '../attach.js';
import { createProcessController } from '../process-controller.js';
import { createRepoOperationRunner } from '../repo-operation-runner.js';
import { createWorkerRuntime } from '../runtime.js';
import { queueFilePath } from '../state-paths.js';
import { SESSION, removeFixtureDir } from './force-fixture.js';
import { createForceHandler } from './handler.js';

/**
 * One simulated OS process. `survives` keeps it alive through SIGTERM and
 * SIGKILL.
 *
 * @typedef {{ pid: number, pgid?: number, started_at: number, survives?: boolean }} FakeProcess
 */

/**
 * The state of one Bead `bd` would report.
 *
 * @typedef {{ status?: string, close_reason?: string, ready?: boolean, blocked?: boolean, metadata?: Record<string, any>, labels?: string[], route?: string|null, spec_id?: string, deps?: any[] }} FakeBead
 */

const OK = { code: 0, stdout: '', stderr: '' };

export const HEAD_SHA = '1'.repeat(40);
export const NEXT_HEAD_SHA = '2'.repeat(40);
export const MERGE_SHA = '3'.repeat(40);

/**
 * One PR as the `gh` adapter answers it. `number` fills the url.
 *
 * @param {Record<string, any> & { number: number }} fields
 */
export function pullRequest(fields) {
  return {
    url: `https://github.com/example/repo/pull/${fields.number}`,
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    merge_state_status: 'CLEAN',
    head_ref: 'UI-1',
    head_sha: HEAD_SHA,
    base_ref: 'main',
    merge_sha: null,
    merged_sha: null,
    ...fields
  };
}

/**
 * The Claude account of a fixture. Launches of one account are spaced
 * process-wide, so every fixture has its own.
 *
 * @param {string} workspace
 */
export function accountOf(workspace) {
  return `${path.basename(path.dirname(workspace))}@example.test`;
}

/**
 * @param {{
 *   queue?: Record<string, any>|((workspace: string) => Record<string, any>),
 *   processes?: FakeProcess[],
 *   beads?: Record<string, FakeBead>,
 *   gh?: Record<string, any>,
 *   prs?: Record<number, Record<string, any>>,
 *   refuseMerge?: () => string|null,
 *   answer_wait_ms?: number,
 *   startup?: () => Promise<unknown>|undefined,
 *   worktree?: Record<string, any>,
 *   git?:(args: string[], options: any) => Promise<{ code: number, stdout: string, stderr: string }|null>|{ code: number, stdout: string, stderr: string }|null,
 *   options?: (workspace: string, parts: { processes: Map<number, FakeProcess>, processController: ReturnType<typeof createProcessController> }) => Record<string, any>
 * }} [input]
 */
export function createAttachedForceFixture(input = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-force-att-'));
  vi.stubEnv('XDG_STATE_HOME', dir);
  // The machine's own verification queue and logins live under HOME.
  vi.stubEnv('HOME', path.join(dir, 'home'));
  // A Worker session runs this suite with its own control variables set.
  vi.stubEnv('BDUI_ATTEMPT_ID', undefined);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const account = accountOf(workspace);

  /** @type {Map<number, FakeProcess>} */
  const processes = new Map(
    (input.processes ?? []).map((item) => [item.pid, item])
  );
  /** @type {[number, unknown][]} */
  const signals = [];
  const processController = createProcessController({
    inspect(pid) {
      const found = processes.get(pid);
      return found
        ? {
            ok: true,
            alive: true,
            pgid: found.pgid ?? found.pid,
            started_at: found.started_at
          }
        : { ok: true, alive: false, pgid: null, started_at: null };
    },
    groupAlive: (pgid) =>
      [...processes.values()].some((item) => (item.pgid ?? item.pid) === pgid),
    signal(target, signal) {
      signals.push([target, signal]);
      for (const item of [...processes.values()]) {
        if (
          (item.pgid ?? item.pid) === -target &&
          !item.survives &&
          (signal === 'SIGTERM' || signal === 'SIGKILL')
        ) {
          processes.delete(item.pid);
        }
      }
    },
    wait: async () => {}
  });

  /** @type {Record<string, FakeBead & { status: string, metadata: Record<string, any> }>} */
  const beads = Object.fromEntries(
    Object.entries(input.beads ?? {}).map(([id, bead]) => [
      id,
      { ...bead, status: bead.status ?? 'open', metadata: bead.metadata ?? {} }
    ])
  );
  /** @param {string} id */
  const beadOf = (id) =>
    (beads[id] ??= { status: 'open', metadata: /** @type {any} */ ({}) });
  const bd = {
    async snapshotBead(/** @type {string} */ id) {
      const bead = beadOf(id);
      return {
        bead_id: id,
        ready: bead.ready ?? bead.status === 'open',
        blocked: bead.blocked ?? false,
        repo: workspace,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude',
        model: 'opus',
        effort: 'high',
        workflow_mode: null,
        route: bead.route ?? null,
        status: bead.status,
        labels: bead.labels ?? [],
        deps: bead.deps ?? [],
        ...(bead.metadata.awaiting_user === undefined
          ? {}
          : { awaiting_user: bead.metadata.awaiting_user })
      };
    },
    async readIssue(/** @type {string} */ id) {
      const bead = beadOf(id);
      return {
        id,
        status: bead.status,
        ...(bead.spec_id ? { spec_id: bead.spec_id } : {}),
        labels: bead.labels ?? [],
        metadata: bead.metadata,
        dependencies: bead.deps ?? []
      };
    },
    readStatus: async (/** @type {string} */ id) => beadOf(id).status,
    async closeAfterLanding(
      /** @type {string} */ id,
      /** @type {string} */ kind,
      /** @type {string} */ sha
    ) {
      await this.setStatus(id, 'closed');
      beadOf(id).close_reason = kind + ': ' + sha;
    },
    async setStatus(/** @type {string} */ id, /** @type {string} */ status) {
      beadOf(id).status = status;
      delete beadOf(id).close_reason;
    },
    readMetadata: async (
      /** @type {string} */ id,
      /** @type {string} */ key
    ) =>
      key === 'workflow_mode'
        ? 'fast_track'
        : key === 'workflow_mode_source'
          ? 'worker'
          : (beadOf(id).metadata[key] ?? null),
    async setMetadata(
      /** @type {string} */ id,
      /** @type {string} */ key,
      /** @type {string} */ value
    ) {
      beadOf(id).metadata[key] = value;
    },
    async unsetMetadata(/** @type {string} */ id, /** @type {string} */ key) {
      delete beadOf(id).metadata[key];
    },
    async updateFields(
      /** @type {string} */ id,
      /** @type {{ status?: string, set?: Record<string, string>, unset?: string[] }} */ fields
    ) {
      const bead = beadOf(id);
      bead.status = fields.status ?? bead.status;
      Object.assign(bead.metadata, fields.set);
      for (const key of fields.unset ?? []) {
        delete bead.metadata[key];
      }
    },
    listChildren: async () => [],
    async listDeps() {
      return [];
    },
    async scanBeads() {
      return {
        pr_rows: Object.entries(beads)
          .filter(
            ([, bead]) => bead.status === 'resolved' && bead.metadata.pr_url
          )
          .map(([bead_id, bead]) => ({
            bead_id,
            pr_url: bead.metadata.pr_url,
            metadata: {}
          })),
        statuses: Object.fromEntries(
          Object.entries(beads).map(([id, bead]) => [id, bead.status])
        )
      };
    }
  };

  const prs = input.prs ?? {};
  /** @type {[number, string][]} */
  const merges = [];
  const gh = {
    checkAvailability: async () => ({ state: 'ok' }),
    repoSlug: async () => 'example/repo',
    async prDetail(/** @type {string} */ _repo, /** @type {number} */ number) {
      return prs[number]
        ? { state: 'ok', data: pullRequest({ number, ...prs[number] }) }
        : { state: 'error', reason: 'gh_failed', failure_class: 'not_found' };
    },
    async mergeSquash(
      /** @type {string} */ _repo,
      /** @type {number} */ number,
      /** @type {string} */ head_sha
    ) {
      merges.push([number, head_sha]);
      const refused = input.refuseMerge?.();
      if (refused) {
        return { state: 'error', reason: refused };
      }
      Object.assign(prs[number], {
        state: 'MERGED',
        merge_sha: MERGE_SHA,
        merged_sha: MERGE_SHA
      });
      return { state: 'ok', data: null };
    },
    ...input.gh
  };

  const worktree = {
    pathFor: (/** @type {string} */ _repo, /** @type {string} */ id) =>
      path.join(dir, 'worktrees', id),
    exists: () => false,
    add: async (/** @type {{ bead_id: string }} */ { bead_id }) => ({
      path: path.join(dir, 'worktrees', bead_id),
      branch: bead_id,
      base_oid: 'b'.repeat(40)
    }),
    remove: async () => OK,
    removeByBranch: async () => ({ ok: true, removed: false, reason: null }),
    removeCompleted: async () => ({
      ok: true,
      removed: false,
      reason: null,
      worktree_removed: false,
      branch_removed: false
    }),
    withTopologyLock: async (
      /** @type {string} */ _repo,
      /** @type {() => Promise<any>} */ work
    ) => work(),
    ...input.worktree
  };

  /** @type {{ bead: any, settings: any }[]} */
  const spawns = [];
  let request_seq = 0;
  /** @type {any[]} */
  const attachments = [];

  if (input.queue) {
    const file = queueFilePath(workspace);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        typeof input.queue === 'function' ? input.queue(workspace) : input.queue
      )
    );
  }

  function start() {
    const runtime = createWorkerRuntime();
    vi.spyOn(
      runtime.interactiveLauncher,
      'listPanesExtended'
    ).mockResolvedValue({ ok: true, rows: [] });
    vi.spyOn(runtime.interactiveLauncher, 'paneAlive').mockResolvedValue(
      'dead'
    );
    const att = createWorkerAttachment(workspace, {
      runtime,
      forceHandler: () => handler,
      bd,
      worktree,
      processController,
      gh,
      gitRun: async (args, options) => (await input.git?.(args, options)) ?? OK,
      verify: {
        verifyPrSubmitted: async () => ({ ok: true, reason: 'ok' })
      },
      admission: { validate: async () => ({ ok: true }) },
      notify: { enabled: false },
      kvGet: async () => ({ ok: true, value: undefined }),
      accountCatalog: createAccountCatalog({
        listClaude: async () => ({
          ok: true,
          active_key: account,
          accounts: [{ key: account, email: account }]
        }),
        listCodex: async () => ({ ok: true, active_key: null, accounts: [] })
      }),
      resolveBase: async () => ({
        ok: /** @type {const} */ (true),
        base: 'main',
        declared: false,
        remote: 'origin',
        remote_ref: 'refs/remotes/origin/main',
        base_oid: 'b'.repeat(40),
        local_only: false
      }),
      makeRunner: () => ({
        name: 'claude',
        spawn(
          /** @type {any} */ bead,
          /** @type {string} */ _ws,
          /** @type {any} */ settings
        ) {
          const pid = 70_000 + spawns.length;
          processes.set(pid, { pid, started_at: 5_000 });
          spawns.push({ bead, settings });
          return {
            bead_id: bead.id,
            pid,
            process_identity: { pid, pgid: pid, started_at: 5_000 },
            kill: () => processes.delete(pid),
            events: new EventEmitter(),
            done: new Promise(() => {}),
            guard_mirror: 'verified',
            prompts: { system_prompt: null, task_prompt: null }
          };
        }
      }),
      // A seeded pid is one of this table, never one of the machine's.
      repoOperationDeps: {
        runner: createRepoOperationRunner({
          processController,
          // The workspace of this fixture is no repository with commits.
          integratedVerification: async () => true
        })
      },
      ...input.options?.(workspace, { processes, processController })
    });
    attachments.push(att);
    const store = runtime.queueStore;
    const handler = createForceHandler({
      workspace,
      store,
      gate: haltGateOf(workspace),
      answer_wait_ms: input.answer_wait_ms,
      startup: input.startup,
      attachment: () => att,
      runtime: () => runtime,
      ports: () => ({
        externalPr: (bead_id) => !!runtime.externalPrs.get(workspace, bead_id),
        externalWait: (wait_id) => {
          const record = runtime.externalWait.get(workspace, wait_id);
          return 'bead_id' in record ? { bead_id: record.bead_id } : null;
        }
      })
    });
    /**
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
      runtime,
      att,
      store,
      handler,
      force,
      queue: () => store.snapshot(workspace)
    };
  }

  return {
    dir,
    workspace,
    processes,
    signals,
    beads,
    bd,
    prs,
    merges,
    spawns,
    ...start(),
    restart: start,
    dispose() {
      for (const att of attachments) {
        att.waitJudge?.stop();
        att.discardCoordinator?.stop?.();
        att.prPoller?.stop();
        att.providerHealth?.stop(workspace);
        att.stopProviderHoldFanout?.();
        att.stopExternalWaitHooks?.();
        att.noticeOwner?.stop();
      }
      vi.unstubAllEnvs();
      removeFixtureDir(dir);
    }
  };
}

/**
 * The step names and results of an answer, for one readable assertion.
 *
 * @param {{ steps?: { step: string, result: string }[] }} answer
 */
export function stepsOf(answer) {
  return (answer.steps ?? []).map(({ step, result }) => `${step} → ${result}`);
}
