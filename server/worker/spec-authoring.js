/** Fresh spec conversations for prerequisites and Worker follow-ups. */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { activeAttemptStates } from '../../app/utils/active-attempts.js';
import { workerLabels } from '../../app/utils/worker-eligibility.js';
import { kvGetJson, runBdJsonProjected, runShell } from '../bd.js';
import { DEFAULT_INQUIRY_TMUX_SESSION, getConfig } from '../config.js';
import {
  conversationAutoLaunchEnabled,
  freshConversationRuntime,
  getConversationSettings
} from '../conversation-settings.js';
import { planGroupForPath } from '../list-adapters.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import {
  SESSION_DEFAULTS_KV_KEY,
  normalizeSessionDefaults
} from '../session-defaults.js';
import { resolveSpecEvidence } from '../spec-id.js';
import {
  classifyPlanReviewRecord,
  parsePlanApprovalReceipt,
  parsePlanReviewReceipt
} from '../workflow-enrich.js';
import { createBdMetadata } from './bd-metadata.js';
import {
  fillFollowupSpecAuthoringEntry,
  fillSpecAuthoringEntry
} from './direction-inquiry.js';
import { CONVERSATION_FORCE_ENV } from './force/caller.js';
import { queryForeignBlockerStatus } from './foreign-blocker-status.js';
import { createHumanWaitStore } from './human-wait-store.js';
import { latestImplementationSources } from './implementation-attempt.js';
import { createLockManager } from './locks.js';
import { usesThreads } from './notice-owner.js';
import { createNotifier } from './notify.js';
import { emitQueueChanged } from './queue-events.js';
import { specOpeningRefused } from './queue-store.js';
import { agyConversationArgs } from './runner/agy.js';
import { UNKNOWN_RUNNER } from './runner/index.js';
import { launchOnActiveLogin } from './session-launch-accounts.js';
import { SessionReviewReply } from './session-review.js';
import { sharedMarked } from './shared-design.js';
import { resolveTargetBase } from './target-base.js';
import {
  SPEC_AUTHORING_PANE_MARKER,
  createTmuxLauncher
} from './tmux-launcher.js';

const LONG_WAIT_LABEL = 'long-wait';

/** @typedef {{ workspace: string, bead_id: string, blockers: any[], attempt: any|null, tool_fix_id?: string }} SpecEvidence */
/** @typedef {'spec_needed'} SpecAuthoringState */
/** @typedef {{ issue: any, queue: any, ready: boolean|null, root: string|null }} AuthoringInput */
/** @typedef {Pick<import('./queue-store.js').Attempt, 'attempt_id'|'bead_id'|'repo'|'started_at'|'finished_at'>} SourceAttempt */
/** @typedef {{ issue: any, originals: SpecEvidence[], followup?: { sources: string[], attempt?: SourceAttempt } }} AuthoringTarget */
/** @typedef {import('./queue-store.js').InteractiveSession} InteractiveSession */
/** @typedef {{discord_url: string|null, discord_pending: boolean}} DiscordFields */
/** @typedef {(session: InteractiveSession) => DiscordFields} SessionDiscord */
/** @type {Set<string>} Reservations shared by auto triggers and clicks. */
const in_flight = new Set();
const repair_locks = createLockManager();

/** @returns {string[]} */
export function specAuthoringRoots() {
  return getAvailableWorkspaces().map((entry) => path.resolve(entry.path));
}

/** @param {string} root */
async function repairPrefix(root) {
  const result = await runBdJsonProjected(
    'config',
    ['config', 'list', '--json'],
    { cwd: root }
  );
  return result.ok ? result.data.issue_prefix : null;
}

/** @param {string} root */
async function readRepairCandidates(root) {
  const result = await runBdJsonProjected(
    'list',
    ['list', '--all', '--limit', '0', '--json'],
    { cwd: root }
  );
  if (!result.ok || !Array.isArray(result.data)) {
    throw new Error('등록 저장소의 기존 수리 목록 확인 실패');
  }
  return result.data;
}

/**
 * Create the intake draft under an id reserved by its owning rig and defect.
 * The same id also arbitrates between two schedulers and an interrupted write.
 *
 * @param {{repo: string, file: string, symbol: string, action: string, signal: string, reason: string, existing?: string}} diagnosis
 * @param {{bead_id: string, attempt_id: string, tool: string, record: number}} source
 * @param {() => boolean} current
 * @param {{roots?: typeof specAuthoringRoots, prefix?: typeof repairPrefix, candidates?: typeof readRepairCandidates, bdFor?: (root: string) => Pick<ReturnType<typeof createBdMetadata>, 'findIssue'|'createIssue'>, git?: typeof runShell}} [io]
 */
export async function reserveToolRepair(diagnosis, source, current, io = {}) {
  const { repo, file, symbol, action, signal, reason } = diagnosis;
  if (
    !(io.roots || specAuthoringRoots)().includes(repo) ||
    !/^[\w./-]+$/.test(file) ||
    file.split('/').some((part) => !part || part === '..' || part === '.') ||
    !/^[\w.:-]{3,100}$/.test(symbol)
  ) {
    throw new Error('수리 저장소 또는 소스 위치를 확인할 수 없음');
  }
  const code = await (io.git || runShell)(
    'git',
    [
      '--literal-pathspecs',
      'grep',
      '-F',
      '-l',
      '-e',
      symbol,
      'HEAD',
      '--',
      file
    ],
    { cwd: repo }
  );
  if (code.code !== 0 || code.stdout.trim() !== 'HEAD:' + file) {
    throw new Error('수리 저장소에서 진단한 코드를 확인할 수 없음');
  }
  const prefix = await (io.prefix || repairPrefix)(repo);
  if (typeof prefix !== 'string' || !/^[a-z][\w-]*$/i.test(prefix)) {
    throw new Error('수리 저장소의 Bead 접두사를 읽을 수 없음');
  }
  const key = createHash('sha256')
    .update(JSON.stringify([source.tool, action, file, symbol, signal]))
    .digest('hex')
    .slice(0, 20);
  const reserved_id = prefix + '-' + key;
  const marker = 'repair_key: ' + key;
  /** @param {unknown} description */
  function matchesDefect(description) {
    if (typeof description !== 'string') {
      return false;
    }
    if (/^repair_key: /m.test(description)) {
      return description.split('\n').includes(marker);
    }
    return [
      file,
      symbol,
      action,
      signal,
      ...(source.tool === 'shell' ? [] : [source.tool])
    ].every((token) => description.includes(token));
  }
  const release = await repair_locks.dupRunLock(repo, reserved_id);
  try {
    const bd = io.bdFor ? io.bdFor(repo) : createBdMetadata({ cwd: repo });
    const candidates = await (io.candidates || readRepairCandidates)(repo);
    const matches = candidates.filter(
      (row) => row.status !== 'closed' && matchesDefect(row.description)
    );
    if (matches.length > 1) {
      throw new Error('동일 결함의 기존 수리가 여럿임');
    }
    const id = matches[0]?.id || diagnosis.existing || reserved_id;
    if (
      !id.startsWith(prefix + '-') ||
      !/^[a-z][\w-]*-[a-z0-9]+(?:\.\d+)*$/i.test(id) ||
      id === source.bead_id ||
      source.bead_id === reserved_id
    ) {
      throw new Error('수리 Bead 소유권 또는 자기 의존 확인 실패');
    }
    const reserved = await bd.findIssue(reserved_id);
    const chosen = reserved && reserved.status !== 'closed' ? reserved_id : id;
    let issue = chosen === reserved_id ? reserved : await bd.findIssue(chosen);
    if (!issue && chosen === reserved_id && current()) {
      try {
        await bd.createIssue({
          id: chosen,
          title: action + ' 실패 수리',
          type: 'bug',
          priority: 2,
          description: [
            reason,
            'tool: ' + source.tool,
            file + ' · ' + symbol,
            action + ' · ' + signal,
            source.bead_id +
              ' / ' +
              source.attempt_id +
              ' / log record ' +
              source.record,
            marker
          ].join('\n')
        });
      } catch (err) {
        issue = await bd.findIssue(chosen);
        if (!issue) {
          throw err;
        }
      }
      issue = await bd.findIssue(chosen);
    }
    if (issue?.status === 'closed') {
      throw new Error('수리 Bead가 이미 닫혀 있음');
    }
    const description = issue?.description;
    if (
      chosen === source.bead_id ||
      !issue ||
      issue.id !== chosen ||
      typeof description !== 'string' ||
      !(chosen === reserved_id
        ? description.split('\n').includes(marker)
        : matchesDefect(description))
    ) {
      throw new Error('동일 결함의 수리 Bead 되읽기 실패');
    }
    return chosen;
  } finally {
    release();
  }
}

/**
 * Queue membership is the proof's boundary; a removed original blocks nothing.
 *
 * @param {any} queue
 * @returns {Set<string>}
 */
function queuedIds(queue) {
  return new Set(
    [
      ...(queue.queue || []),
      ...(queue.serial_lanes || []).flatMap(
        (/** @type {any} */ lane) => lane.entries || []
      )
    ].map((entry) => entry.bead_id)
  );
}

/**
 * What an original that kept its window still waits for. The list outlives the
 * wait it was read for, so it counts only at the stop the window waits at now.
 *
 * @param {any} attempt - The original's latest attempt.
 * @returns {any[]}
 */
function keptWaitBlockers(attempt) {
  const continuity = attempt?.continuity;
  return attempt?.status === 'running' &&
    !attempt.withdrawn &&
    continuity?.phase === 'waiting' &&
    continuity.wait === 'prerequisite' &&
    !!continuity.stop_id &&
    attempt.prerequisite_wait?.stop_id === continuity.stop_id
    ? attempt.prerequisite_wait.blockers
    : [];
}

/**
 * Fold every evidence point onto its original: both contract points of a
 * queued one, and the list an original waiting in its own window keeps.
 *
 * @param {string} workspace
 * @param {any} queue
 * @returns {SpecEvidence[]}
 */
export function specAuthoringEvidence(workspace, queue) {
  const latest = latestImplementationSources(queue.attempts || {});
  const queued = queuedIds(queue);
  /** @type {SpecEvidence[]} */
  const evidence = [];
  for (const bead_id of new Set([...queued, ...latest.keys()])) {
    const attempt = latest.get(bead_id);
    const kept = keptWaitBlockers(attempt);
    const waiting =
      queued.has(bead_id) &&
      attempt?.status === 'waiting' &&
      attempt.cause === 'prerequisite_unmet';
    const admission = queued.has(bead_id) ? queue.admission?.[bead_id] : null;
    const blockers = [
      ...kept,
      ...(waiting ? attempt.cause_detail?.blockers || [] : []),
      ...(admission?.reason === 'prerequisite_unmet'
        ? admission.blockers || []
        : [])
    ].filter(
      (blocker) => typeof blocker?.id === 'string' && blocker.id.length > 0
    );
    if (blockers.length > 0) {
      const tool_fix_id = attempt?.cause_detail?.tool_fix_id;
      evidence.push({
        workspace,
        bead_id,
        blockers,
        attempt: waiting || kept.length > 0 ? attempt : null,
        ...(typeof tool_fix_id === 'string' ? { tool_fix_id } : {})
      });
    }
  }
  return evidence;
}

/**
 * Whether this queue's own workspace opens the spec windows of its
 * prerequisites and follow-ups by itself. It is a queue value rather than the
 * server-wide conversation switch because each repository decides for the
 * issues registered in it; nobody but this server reads it. A repository that
 * never chose follows the installation's setting.
 *
 * @param {{ spec_authoring_auto_open?: boolean }} queue
 * @param {any} [config]
 * @returns {boolean}
 */
export function specAuthoringOpensAutomatically(queue, config = getConfig()) {
  return (
    queue.spec_authoring_auto_open ??
    config?.worker_direction_inquiry?.enabled === true
  );
}

/**
 * The switch as every screen reads it: what the workspace chose (null when it
 * never did) beside what applies now.
 *
 * @param {{ spec_authoring_auto_open?: boolean }} queue
 */
export function specAuthoringSwitch(queue) {
  return {
    spec_authoring_auto_open: queue.spec_authoring_auto_open ?? null,
    spec_authoring_auto_open_effective: specAuthoringOpensAutomatically(queue)
  };
}

/**
 * Cards can only report prerequisites whose observed metadata is sufficient.
 *
 * @param {AuthoringInput & { blocks: boolean }} input
 * @returns {SpecAuthoringState|null}
 */
export function specAuthoringState(input) {
  return input.blocks && prerequisiteNeedsAuthoring(input) === true
    ? 'spec_needed'
    : null;
}

/**
 * Open work that is neither deferred nor a gate.
 *
 * @param {any} issue
 */
function isOpenWork(issue) {
  if (
    issue?.status !== 'open' ||
    issue.is_gate === true ||
    issue.issue_type === 'gate'
  ) {
    return false;
  }
  const defer = issue.defer ?? issue.defer_until;
  return defer === undefined || defer === null || defer === '';
}

/**
 * A quick_fix that could go into the queue as it is. `awaiting_user` holds a
 * follow-up back wherever its placement is shown, so it does here too.
 *
 * @param {any} issue
 */
function isPlaceable(issue) {
  return (
    isOpenWork(issue) &&
    issue.metadata?.route === 'quick_fix' &&
    !Object.hasOwn(issue.metadata, 'awaiting_user')
  );
}

/**
 * Whether the owner's queue has nothing under way for this Bead: no seat, no
 * run, no PR, no accepted placement still being finished, and no conversation.
 *
 * @param {any} queue
 * @param {string} bead_id
 */
function isUnplaced(queue, bead_id) {
  const relates = (/** @type {any} */ row) => row.bead_id === bead_id;
  const done_at = new Map(
    (queue.done || []).map((/** @type {any} */ row) => [
      row.bead_id,
      row.added_at
    ])
  );
  return (
    !queuedIds(queue).has(bead_id) &&
    !(queue.pr_wait || []).some(relates) &&
    !activeAttemptStates(queue.attempts || {}, done_at).winners.has(bead_id) &&
    queue.followup_requests?.[bead_id]?.state !== 'pending' &&
    !Object.values(queue.interactive_sessions || {}).some(
      (session) => relates(session) && session.settled_at == null
    )
  );
}

/**
 * @param {AuthoringInput} input
 */
function availableForAuthoring({ issue, queue, ready, root }) {
  if (!root || !isOpenWork(issue) || sharedMarked(issue.metadata)) {
    return false;
  }
  if (
    queuedIds(queue).has(issue.id) ||
    Object.values(queue.attempts || {}).some(
      (attempt) => attempt.bead_id === issue.id && attempt.status === 'running'
    )
  ) {
    return false;
  }
  return (
    !workerLabels(issue.labels).includes('spec-after-blocker') || ready === true
  );
}

/**
 * @param {AuthoringInput} input
 * @returns {SpecAuthoringState|null}
 */
function unpublishedSpecTarget(input) {
  return input.issue?.metadata?.route === 'spec_backed' &&
    availableForAuthoring(input) &&
    resolveSpecEvidence(input.issue).evidence !== 'published'
    ? 'spec_needed'
    : null;
}

/** @param {Record<string, any>} meta */
function hasPlanPath(meta) {
  return typeof meta.plan_path === 'string' && meta.plan_path.trim().length > 0;
}

/** @param {Record<string, any>} meta */
function hasPlanReceipts(meta) {
  if (!hasPlanPath(meta)) {
    return false;
  }
  const { kind } = classifyPlanReviewRecord(meta);
  const has_review =
    kind === 'review' ||
    (kind === 'none' && parsePlanReviewReceipt(meta.plan_review) !== null);
  if (!Object.hasOwn(meta, 'plan_approval')) {
    return meta.workflow_mode === 'fast_track' && has_review;
  }
  return parsePlanApprovalReceipt(meta.plan_approval) !== null && has_review;
}

/**
 * Null means a potentially complete plan needs repository evidence.
 *
 * @param {AuthoringInput} input
 * @returns {boolean|null}
 */
function prerequisiteNeedsAuthoring(input) {
  if (!availableForAuthoring(input)) {
    return false;
  }
  const meta = input.issue.metadata ?? {};
  if (
    meta.route_pin_unset === 'proxy_gate' ||
    meta.route_pin_unset === 'route_pin_last'
  ) {
    return false;
  }
  if (meta.route === 'spec_backed') {
    return resolveSpecEvidence(input.issue).evidence !== 'published';
  }
  if (meta.route === 'full_plan') {
    return hasPlanReceipts(meta) ? null : true;
  }
  return (
    meta.route == null ||
    (typeof meta.route === 'string' && meta.route.trim() === '')
  );
}

/**
 * Read outgoing provenance from embedded edges or the single-id `bd dep list`
 * payload, which names the dependency type on the source issue itself.
 *
 * @param {unknown} edges
 * @returns {string[]}
 */
export function discoveredFromSources(edges) {
  /** @type {Set<string>} */
  const sources = new Set();
  for (const edge of Array.isArray(edges) ? edges : []) {
    const id =
      edge?.type === 'discovered-from'
        ? edge.depends_on_id
        : edge?.dependency_type === 'discovered-from'
          ? edge.id
          : null;
    if (typeof id === 'string' && id.length > 0) {
      sources.add(id);
    }
  }
  return [...sources];
}

/**
 * Copy of dotfiles workflow-state.yaml `draft_in_progress.idle_limit_hours`;
 * spec-authoring.cross-runtime.test.js keeps the two equal (ADR UI-jlov).
 */
export const SPEC_DRAFT_IDLE_LIMIT_HOURS = 24;
const SPEC_DRAFT_IDLE_LIMIT_MS = SPEC_DRAFT_IDLE_LIMIT_HOURS * 3_600_000;

/**
 * The instant (epoch ms) an unpublished draft stops counting as in progress,
 * or null when it is not in progress at now_ms. An unreadable `updated_at`
 * never defers, and a future one lies inside the limit.
 *
 * @param {any} issue
 * @param {number} now_ms
 * @returns {number|null}
 */
export function specDraftLimitAt(issue, now_ms) {
  const meta = issue?.metadata;
  const plan_draft =
    meta?.route === 'full_plan' &&
    hasPlanPath(meta) &&
    !parsePlanApprovalReceipt(meta.plan_approval);
  if (!plan_draft && resolveSpecEvidence(issue).evidence !== 'draft') {
    return null;
  }
  const updated_at = issue?.updated_at;
  const updated_ms =
    typeof updated_at === 'string' ? Date.parse(updated_at) : Number.NaN;
  if (Number.isNaN(updated_ms)) {
    return null;
  }
  const limit_ms = updated_ms + SPEC_DRAFT_IDLE_LIMIT_MS;
  return now_ms < limit_ms ? limit_ms : null;
}

/**
 * True while the draft's author is presumed still writing (the idle limit has
 * not yet elapsed since the Bead last changed).
 *
 * @param {any} issue
 * @param {number} now_ms
 * @returns {boolean}
 */
export function specDraftInProgress(issue, now_ms) {
  return specDraftLimitAt(issue, now_ms) !== null;
}

/**
 * @typedef {{ bead_id: string, root_dir: string, originals: Array<{ bead_id: string, root_dir: string }> }} DirectPlacement
 * A prerequisite only a person will queue, with the work that waits for it.
 * @typedef {{ workspace: string, roots: string[], snapshot: (root: string) => any, issue: (root: string, id: string) => any, owner: (workspace: string, blocker: any) => string|null }} ProjectionInput
 */

/**
 * Every prerequisite an original of a registered repository waits for now,
 * with the queue of the repository that owns the prerequisite.
 *
 * @param {ProjectionInput} input
 */
function* projectedPrerequisites(input) {
  for (const root of new Set([input.workspace, ...input.roots])) {
    const queue = input.snapshot(root);
    for (const evidence of specAuthoringEvidence(root, queue)) {
      for (const blocker of evidence.blockers) {
        const owner = input.owner(root, blocker);
        if (owner) {
          yield { evidence, blocker, owner, queue: input.snapshot(owner) };
        }
      }
    }
  }
}

/**
 * File one projected prerequisite under every card of this workspace it
 * concerns: its own and the original's.
 *
 * @param {Record<string, any[]>} out
 * @param {string} workspace
 * @param {{ bead_id: string, root_dir: string }} target
 * @param {SpecEvidence} evidence
 */
function fileTarget(out, workspace, target, evidence) {
  for (const id of [
    ...(target.root_dir === workspace ? [target.bead_id] : []),
    ...(evidence.workspace === workspace ? [evidence.bead_id] : [])
  ]) {
    const entries = (out[id] ||= []);
    if (
      !entries.some(
        (entry) =>
          entry.bead_id === target.bead_id && entry.root_dir === target.root_dir
      )
    ) {
      entries.push(target);
    }
  }
}

/**
 * Live projections are derived from observed issue rows and dependency proofs;
 * absence of a row or its owner yields no badge or button.
 *
 * @param {ProjectionInput & { ready: (root: string, id: string) => boolean|null, followups?: Iterable<any>, sessionDiscord?: SessionDiscord }} input
 * @returns {Record<string, any[]>}
 */
export function projectSpecAuthoring(input) {
  /** @type {Record<string, any[]>} */
  const out = {};
  for (const prerequisite of projectedPrerequisites(input)) {
    const { evidence, blocker, owner } = prerequisite;
    const state = specAuthoringState({
      issue: input.issue(owner, blocker.id),
      queue: prerequisite.queue,
      ready: input.ready(owner, blocker.id),
      root: owner,
      blocks: true
    });
    if (!state) {
      continue;
    }
    const target = {
      ...projectTarget(
        owner,
        blocker.id,
        prerequisite.queue,
        input.sessionDiscord
      ),
      state
    };
    fileTarget(out, input.workspace, target, evidence);
  }
  const queue = input.snapshot(input.workspace);
  for (const issue of input.followups || []) {
    if (
      !out[issue.id]?.some(
        (entry) =>
          entry.bead_id === issue.id && entry.root_dir === input.workspace
      ) &&
      unpublishedSpecTarget({
        issue,
        queue,
        ready: input.ready(input.workspace, issue.id),
        root: input.workspace
      })
    ) {
      (out[issue.id] ||= []).push(
        projectTarget(input.workspace, issue.id, queue)
      );
    }
  }
  return out;
}

/**
 * The prerequisites a person was told to queue and that still have no place.
 * The setting is not asked again: turning it back on queues nothing that was
 * already left behind.
 *
 * @param {ProjectionInput} input
 * @returns {Record<string, DirectPlacement[]>}
 */
export function projectDirectPlacement(input) {
  /** @type {Record<string, DirectPlacement[]>} */
  const out = {};
  /** @type {Map<string, DirectPlacement>} */
  const targets = new Map();
  for (const prerequisite of projectedPrerequisites(input)) {
    const { evidence, blocker, owner, queue } = prerequisite;
    if (
      !Object.hasOwn(queue.direct_placement_notices || {}, blocker.id) ||
      !isUnplaced(queue, blocker.id) ||
      !isPlaceable(input.issue(owner, blocker.id))
    ) {
      continue;
    }
    const key = `${owner}\0${blocker.id}`;
    /** @type {DirectPlacement} */
    const target = targets.get(key) || {
      bead_id: blocker.id,
      root_dir: owner,
      originals: []
    };
    targets.set(key, target);
    if (
      !target.originals.some(
        (original) =>
          original.bead_id === evidence.bead_id &&
          original.root_dir === evidence.workspace
      )
    ) {
      target.originals.push({
        bead_id: evidence.bead_id,
        root_dir: evidence.workspace
      });
    }
    fileTarget(out, input.workspace, target, evidence);
  }
  return out;
}

/**
 * @param {string} root
 * @param {string} bead_id
 * @param {import('./queue-store.js').Queue} queue
 * @param {SessionDiscord} [sessionDiscord]
 */
function projectTarget(root, bead_id, queue, sessionDiscord) {
  const live = Object.values(queue.interactive_sessions || {}).filter(
    (session) =>
      session.bead_id === bead_id &&
      session.state === 'live' &&
      session.settled_at == null
  );
  const window = live.find((session) => session.kind === 'spec_authoring');
  return {
    bead_id,
    root_dir: root,
    expected_revision: queue.revision,
    launch_blocked: live.length > 0,
    interactive_session: window
      ? {
          kind: window.kind,
          state: window.state,
          closing: false,
          turn_state: window.turn_state ?? null,
          turn_state_since: window.turn_state_since ?? null,
          last_message: window.last_message
            ? { text: window.last_message.text, at: window.last_message.at }
            : null,
          startup_wait: window.startup_wait,
          ...sessionDiscord?.(window)
        }
      : null
  };
}

/**
 * @param {string} root
 * @param {string} bead_id
 * @returns {Promise<any>}
 */
export async function readSpecAuthoringIssue(root, bead_id) {
  const result = await runBdJsonProjected('show', ['show', bead_id, '--json'], {
    cwd: root,
    expected_id: bead_id
  });
  return result.ok ? result.data : null;
}

/**
 * Check both immutable trees and the registration in the prerequisite's rig.
 * A successful ls-tree with no matching blob proves absence. A failed read
 * leaves the prerequisite pending another observation.
 *
 * @param {string} root
 * @param {any} issue
 * @returns {Promise<boolean|null>}
 */
async function readPlanCompletion(root, issue) {
  const gitRun = (
    /** @type {string[]} */ args,
    /** @type {{ cwd?: string, timeout_ms?: number }} */ options
  ) => runShell('git', args, options);
  const base = await resolveTargetBase({ repo: root, gitRun });
  if (!base.ok) {
    return null;
  }
  const plan_path = issue.metadata.plan_path.trim();
  const approval = parsePlanApprovalReceipt(issue.metadata.plan_approval);
  const commits = new Set([base.base_oid]);
  if (approval) {
    const commit = await gitRun(
      ['rev-parse', '--verify', '--quiet', `${approval.sha}^{commit}`],
      { cwd: root }
    );
    if (commit.code !== 0) {
      return commit.code === 1 ? false : null;
    }
    commits.add(commit.stdout.trim());
  }
  for (const commit of commits) {
    const entry = await gitRun(
      [
        '--literal-pathspecs',
        'ls-tree',
        '--full-tree',
        '-z',
        commit,
        '--',
        plan_path
      ],
      { cwd: root }
    );
    if (entry.code !== 0) {
      return null;
    }
    if (
      !/^\d+ blob /.test(entry.stdout) ||
      !entry.stdout.endsWith(`\t${plan_path}\0`)
    ) {
      return false;
    }
  }
  const rows = await runBdJsonProjected(
    'list',
    ['list', '--all', '--limit', '0', '--json'],
    { cwd: root }
  );
  if (!rows.ok) {
    return null;
  }
  const group = planGroupForPath({ all: rows.data }, plan_path);
  return group?.members.some((member) => member.id === issue.id) ?? false;
}

/**
 * @param {string} root
 * @param {string} bead_id
 * @returns {Promise<boolean|null>}
 */
export async function readSpecAuthoringReady(root, bead_id) {
  const result = await runBdJsonProjected(
    'ready',
    ['ready', '--limit', '1000', '--json'],
    { cwd: root }
  );
  return result.ok && Array.isArray(result.data)
    ? result.data.some((row) => row.id === bead_id)
    : null;
}

/**
 * @param {string} root
 * @param {string} bead_id
 */
async function readFollowupSources(root, bead_id) {
  const result = await runBdJsonProjected(
    'dep',
    ['dep', 'list', bead_id, '--json'],
    { cwd: root }
  );
  return result.ok ? discoveredFromSources(result.data) : null;
}

/**
 * @param {string} root
 * @param {number} started_at
 */
async function readFollowupCandidates(root, started_at) {
  // Use the same timezone slack as the cross-rig discovered-from reader.
  // The exact inclusive interval is checked on the returned timestamps.
  const after = new Date(started_at - 86_400_000).toISOString();
  const result = await runBdJsonProjected(
    'list',
    [
      'list',
      '--status',
      'open',
      '--limit',
      '0',
      '--created-after',
      after,
      '--json'
    ],
    { cwd: root }
  );
  return result.ok ? result.data : null;
}

/**
 * What a repository's own defaults say about queueing its small prerequisites
 * and follow-ups by themselves (`followup_auto_placement`; absent means on).
 * Null means the setting could not be read, which is neither answer.
 *
 * @param {import('../bd.js').KvGetResult|null|undefined} read
 * @returns {boolean|null}
 */
export function followupPlacementOf(read) {
  if (read?.ok !== true || read.warning) {
    return null;
  }
  return (
    normalizeSessionDefaults(read.value).values.followup_auto_placement !==
    false
  );
}

/** @param {string} root */
async function readFollowupPlacement(root) {
  return followupPlacementOf(
    await kvGetJson(SESSION_DEFAULTS_KV_KEY, { cwd: root })
  );
}

/**
 * Fresh sessions never acquire an attempt or change an original's queue state.
 * The durable reservation is written before the first launch or notification.
 *
 * @param {{
 *   store: Pick<ReturnType<typeof import('./queue-store.js').createQueueStore>, 'snapshot'|'claimSpecAuthoring'|'reopenSpecAuthoring'|'finishSpecAuthoring'|'markSpecAuthoringClick'|'claimDirectPlacementNotice'|'recordInteractiveSession'|'recordConversationRefusal'>,
 *   launcher?: Pick<ReturnType<typeof createTmuxLauncher>, 'launch'|'listPanes'>,
 *   notifier?: Pick<ReturnType<typeof createNotifier>, 'conversationConfirm'>,
 *   readIssue?: typeof readSpecAuthoringIssue, readReady?: typeof readSpecAuthoringReady,
 *   readHumanWaits?: ReturnType<typeof createHumanWaitStore>['list'],
 *   readPlanCompletion?: typeof readPlanCompletion,
 *   readFollowupPlacement?: typeof readFollowupPlacement,
 *   readCandidates?: typeof readFollowupCandidates, readSources?: typeof readFollowupSources,
 *   listFollowupRoots?: () => string[],
 *   resolveForeign?: typeof queryForeignBlockerStatus,
 *   listRoots?: () => string[], getConfig?: () => any,
 *   autoLaunchEnabled?: (config_enabled: boolean) => boolean,
 *   currentRunner?: (root: string, issue: any) => string|null,
 *   conversationSettings?: typeof getConversationSettings,
 *   existsSync?: (file: string) => boolean, now?: () => number,
 *   onDraftDeferred?: (input: { workspace: string, root: string, blocker: any, until_ms: number }) => void,
 *   onDraftSettled?: (input: { root: string, bead_id: string }) => void
 * }} deps
 */
export function createSpecAuthoring(deps) {
  const launcher = deps.launcher || createTmuxLauncher();
  const notifier =
    deps.notifier || createNotifier({ getConfig, discordOnly: usesThreads });
  const issueOf = deps.readIssue || readSpecAuthoringIssue;
  const readyOf = deps.readReady || readSpecAuthoringReady;
  const planCompletion = deps.readPlanCompletion || readPlanCompletion;
  const placementOf = deps.readFollowupPlacement || readFollowupPlacement;
  const candidatesOf = deps.readCandidates || readFollowupCandidates;
  const sourcesOf = deps.readSources || readFollowupSources;
  const foreignOf = deps.resolveForeign || queryForeignBlockerStatus;
  const now = deps.now || Date.now;
  const readHumanWaits =
    deps.readHumanWaits ||
    ((/** @type {string} */ root) => createHumanWaitStore().list(root));

  /**
   * @param {string} root
   * @param {any} issue
   */
  function isLongWait(root, issue) {
    return (
      workerLabels(issue.labels).includes(LONG_WAIT_LABEL) ||
      readHumanWaits(root).some(
        (row) => row.bead_id === issue.id && row.wait_kind === 'fact'
      )
    );
  }

  /** @param {string} workspace */
  function evidenceOf(workspace) {
    return [
      ...new Set([workspace, ...(deps.listRoots || specAuthoringRoots)()])
    ].flatMap((root) => specAuthoringEvidence(root, deps.store.snapshot(root)));
  }

  /**
   * @param {SpecEvidence} evidence
   * @param {any} blocker
   * @returns {Promise<string|null>}
   */
  async function ownerOf(evidence, blocker) {
    if (!blocker.rig) {
      return evidence.workspace;
    }
    const resolved = await foreignOf(blocker.id, evidence.workspace);
    return resolved.ok ? resolved.owner_root : null;
  }

  /**
   * A prerequisite with the originals it blocks now. Without an original it is
   * not read at all, and `unread` says a lookup failed.
   *
   * @param {string} root
   * @param {string} bead_id
   * @returns {Promise<{ issue: any, originals: SpecEvidence[], unread: boolean }>}
   */
  async function findPrerequisite(root, bead_id) {
    let unread = false;
    /** @type {SpecEvidence[]} */
    const originals = [];
    for (const evidence of evidenceOf(root)) {
      for (const blocker of evidence.blockers.filter(
        (entry) => entry.id === bead_id
      )) {
        const owner = await ownerOf(evidence, blocker);
        if (owner === null) {
          unread = true;
        }
        if (owner === root) {
          originals.push(evidence);
          break;
        }
      }
    }
    if (originals.length === 0) {
      return { issue: null, originals, unread };
    }
    const issue = await issueOf(root, bead_id);
    return issue?.id === bead_id
      ? { issue, originals, unread: false }
      : { issue: null, originals, unread: true };
  }

  /**
   * The target judgment plus whether a lookup failed (`unread`), which is no
   * verdict on the prerequisite.
   *
   * @param {string} root
   * @param {string} bead_id
   * @param {ReturnType<typeof findPrerequisite>} [found]
   */
  async function judgeTarget(
    root,
    bead_id,
    found = findPrerequisite(root, bead_id)
  ) {
    const { issue, originals, unread } = await found;
    if (!issue) {
      return { target: null, unread };
    }
    const needs_ready = workerLabels(issue.labels).includes(
      'spec-after-blocker'
    );
    const ready = needs_ready ? await readyOf(root, bead_id) : null;
    if (needs_ready && ready === null) {
      return { target: null, unread: true };
    }
    let needed = prerequisiteNeedsAuthoring({
      issue,
      queue: deps.store.snapshot(root),
      ready,
      root
    });
    if (needed === null) {
      const complete = await planCompletion(root, issue).catch(() => null);
      if (complete === null) {
        return { target: null, unread: true };
      }
      needed = !complete;
    }
    return {
      target: needed ? { issue, state: 'spec_needed', originals } : null,
      unread: false
    };
  }

  /** @param {string} reason */
  function refused(reason) {
    return { launched: false, session: 'not_launched', reason };
  }

  /**
   * The originals that still wait for this Bead. A wait can end during the
   * reads that led here, and nothing may be reserved for one that did.
   *
   * @param {string} bead_id
   * @param {SpecEvidence[]} originals
   */
  function stillWaiting(bead_id, originals) {
    return originals.flatMap(({ workspace, bead_id: original_id }) =>
      specAuthoringEvidence(workspace, deps.store.snapshot(workspace)).filter(
        (evidence) =>
          evidence.bead_id === original_id &&
          evidence.blockers.some((blocker) => blocker.id === bead_id)
      )
    );
  }

  /** @param {string} root */
  function repositoryOpens(root) {
    return specAuthoringOpensAutomatically(
      deps.store.snapshot(root),
      (deps.getConfig || getConfig)()
    );
  }

  /**
   * Whether an original waits for this Bead as the repair of its own tool
   * failure. Self-repair stays with the server-wide conversation switch.
   *
   * @param {string} bead_id
   * @param {AuthoringTarget} target
   */
  function repairsTool(bead_id, target) {
    return target.originals.some(
      (original) => original.tool_fix_id === bead_id
    );
  }

  /**
   * @param {string} root
   * @param {string} bead_id
   * @param {AuthoringTarget} target
   */
  function opensAutomatically(root, bead_id, target) {
    return repairsTool(bead_id, target)
      ? (deps.autoLaunchEnabled || conversationAutoLaunchEnabled)(
          (deps.getConfig || getConfig)()?.worker_direction_inquiry?.enabled ===
            true
        )
      : repositoryOpens(root);
  }

  /**
   * @param {string|null} repo
   * @param {string} bead_id
   */
  function preservedWorktree(repo, bead_id) {
    const worktree = repo ? path.join(repo, '.worktrees', bead_id) : null;
    return worktree && (deps.existsSync || fs.existsSync)(worktree)
      ? worktree
      : null;
  }

  /**
   * @param {string} root
   * @param {string} bead_id
   */
  function hasLiveSession(root, bead_id) {
    return Object.values(
      deps.store.snapshot(root).interactive_sessions || {}
    ).some(
      (record) => record.bead_id === bead_id && record.settled_at === null
    );
  }

  /**
   * @param {string} root
   * @param {string} bead_id
   */
  async function conversationGate(root, bead_id) {
    if (hasLiveSession(root, bead_id)) {
      return refused('live_conversation');
    }
    const panes = await launcher.listPanes(SPEC_AUTHORING_PANE_MARKER);
    if (!panes.ok) {
      return refused('mux_unavailable');
    }
    if (panes.rows.some((pane) => pane.key === bead_id && pane.dead === '0')) {
      return refused('live_conversation');
    }
    return null;
  }

  /**
   * @param {string} root
   * @param {string} bead_id
   * @param {AuthoringTarget} target
   * @param {boolean} automatic
   * @param {((runtime: string, mode: string) => Promise<Record<string,string>>)} [review]
   */
  async function launch(root, bead_id, target, automatic, review) {
    // Without a wired resolver the conversation keeps its claude default. When
    // the conversation inherits a runner that is not registered (`null` is how
    // dispatch resolution reports `unknown_runner`), it is refused rather than
    // run as claude (UI-6o70); a fixed conversation runtime never inherits.
    const inherited = deps.currentRunner
      ? deps.currentRunner(root, target.issue)
      : 'claude';
    const runner = freshConversationRuntime(
      (deps.conversationSettings || getConversationSettings)(),
      inherited
    );
    if (runner !== 'claude' && runner !== 'codex' && runner !== 'agy') {
      return refused(UNKNOWN_RUNNER);
    }
    const review_env = review ? await review(runner, 'fresh') : null;
    const block = target.followup
      ? fillFollowupSpecAuthoringEntry({
          runtime: runner,
          bead_id,
          sources: target.followup.sources,
          automatic,
          attempt: target.followup.attempt?.attempt_id,
          worktree: target.followup.attempt
            ? preservedWorktree(
                target.followup.attempt.repo,
                target.followup.attempt.bead_id
              )
            : null
        })
      : await prerequisiteEntry(bead_id, target.originals, automatic, runner);
    const session_id = runner === 'claude' ? randomUUID() : null;
    const tmux_session =
      (deps.getConfig || getConfig)()?.worker_direction_inquiry?.tmux_session ||
      DEFAULT_INQUIRY_TMUX_SESSION;
    const outcome = await launchOnActiveLogin(runner, () =>
      launcher.launch({
        env: { ...CONVERSATION_FORCE_ENV, ...review_env },
        marker: SPEC_AUTHORING_PANE_MARKER,
        key: bead_id,
        tmux_session,
        window_name: bead_id,
        cwd: root,
        runner,
        placement: automatic ? 'inquiry' : 'user',
        // agy takes its first input through `-i` and, like codex, names its own
        // session id, read later (agy-runtime §3.6).
        commandArgs: session_id
          ? ['--session-id', session_id, block]
          : runner === 'agy'
            ? agyConversationArgs({ prompt: block })
            : [block]
      })
    );
    if (outcome.session === 'launched') {
      const at = now();
      const source = target.followup
        ? (target.followup.attempt?.bead_id ?? target.followup.sources[0])
        : target.originals[0]?.bead_id;
      deps.store.recordInteractiveSession(root, {
        bead_id,
        kind: 'spec_authoring',
        provider: runner,
        session_id,
        session_id_source: session_id ? 'launch' : null,
        ...(source
          ? {
              authoring: {
                source,
                kind: target.followup ? 'followup' : 'prerequisite',
                origin: automatic ? 'automatic' : 'click'
              }
            }
          : {}),
        mode: 'fresh',
        source: 'fresh',
        forked_from: null,
        fallback_reason: null,
        attempt_id: null,
        failure_class: null,
        tmux_session: outcome.tmux_session,
        tmux_window: outcome.tmux_window,
        pane_id: outcome.pane_id,
        mux: outcome.mux,
        cwd: root,
        launched_at: at,
        last_seen_alive_at: at,
        settled_at: null,
        settled_by: null,
        state: 'live',
        exit_requested_at: null,
        defer_since: null,
        ...(typeof outcome.codex_project_untrusted === 'boolean'
          ? { codex_project_untrusted: outcome.codex_project_untrusted }
          : {}),
        conversation: null
      });
      emitQueueChanged(root);
      for (const original of target.originals) {
        if (original.workspace !== root) {
          emitQueueChanged(original.workspace);
        }
      }
    }
    return {
      ...outcome,
      launched: outcome.session === 'launched',
      mode: 'fresh',
      runner,
      session_id
    };
  }

  /**
   * @param {string} bead_id
   * @param {SpecEvidence[]} originals
   * @param {boolean} automatic
   * @param {import('./attempt-facts.js').ConversationRuntime} runtime
   */
  async function prerequisiteEntry(bead_id, originals, automatic, runtime) {
    /** @type {string[]} */
    const prerequisites = [];
    /** @type {string[]} */
    const worktrees = [];
    for (const original of originals) {
      const issue = await issueOf(original.workspace, original.bead_id);
      const lines =
        typeof issue?.notes === 'string'
          ? issue.notes
              .split('\n')
              .filter((/** @type {string} */ line) =>
                line.trim().startsWith('prerequisite:')
              )
          : [];
      prerequisites.push(
        `${original.bead_id}: ${lines.join('\n') || '(없음)'}`
      );
      const worktree = preservedWorktree(
        original.attempt?.repo ?? null,
        original.bead_id
      );
      worktrees.push(`${original.bead_id}: ${worktree || '(없음)'}`);
    }
    return fillSpecAuthoringEntry({
      runtime,
      bead_id,
      originals: originals.map((entry) => entry.bead_id).join(', '),
      prerequisites: prerequisites.join('\n'),
      attempts: originals
        .map(
          (entry) =>
            `${entry.bead_id}: ${entry.attempt?.attempt_id || '(없음)'}`
        )
        .join('\n'),
      worktrees: worktrees.join('\n'),
      automatic
    });
  }

  /**
   * @param {string} root
   * @param {any} issue
   * @param {boolean} automatic
   */
  async function judgeFollowup(root, issue, automatic) {
    if (
      !issue ||
      (automatic &&
        (resolveSpecEvidence(issue).evidence !== 'none' ||
          isLongWait(root, issue)))
    ) {
      return { state: null, unread: false };
    }
    const needs_ready = workerLabels(issue.labels).includes(
      'spec-after-blocker'
    );
    const ready = needs_ready ? await readyOf(root, issue.id) : null;
    return {
      state: unpublishedSpecTarget({
        issue,
        queue: deps.store.snapshot(root),
        ready,
        root
      }),
      unread: needs_ready && ready === null
    };
  }

  /**
   * @param {string} root
   * @param {string} bead_id
   * @param {AuthoringTarget & { followup: NonNullable<AuthoringTarget['followup']> }} target
   * @param {string} source_id
   */
  async function openFollowupAutomatically(root, bead_id, target, source_id) {
    let gate;
    try {
      gate = await conversationGate(root, bead_id);
    } catch {
      gate = refused('error');
    }
    if (
      gate?.reason === 'live_conversation' ||
      isLongWait(root, target.issue) ||
      !deps.store.claimSpecAuthoring(root, bead_id, true).ok
    ) {
      return;
    }
    let outcome;
    try {
      outcome = opensAutomatically(root, bead_id, target)
        ? (gate ?? (await launch(root, bead_id, target, true)))
        : refused('disabled');
    } catch {
      outcome = refused('error');
    }
    deps.store.finishSpecAuthoring(
      root,
      bead_id,
      {
        session: outcome.session,
        reason: 'reason' in outcome ? outcome.reason : null
      },
      true
    );
    await notifier.conversationConfirm({
      bead_id,
      repo: root,
      ...outcome,
      followup_spec_authoring: { source_id }
    });
  }

  /**
   * @param {string} root
   * @param {string} bead_id
   * @param {SourceAttempt} source
   * @returns {Promise<boolean>} False when a required lookup failed.
   */
  async function observeFollowup(root, bead_id, source) {
    const key = `${root}\0${bead_id}`;
    let sources, issue;
    try {
      if (
        Object.hasOwn(
          deps.store.snapshot(root).followup_spec_authoring_launches,
          bead_id
        )
      ) {
        return true;
      }
      sources = await sourcesOf(root, bead_id);
      if (!sources?.includes(source.bead_id)) {
        return sources !== null;
      }
      issue = await issueOf(root, bead_id);
      if (issue?.id !== bead_id) {
        return false;
      }
      const { state, unread } = await judgeFollowup(root, issue, true);
      if (unread || !state) {
        return !unread;
      }
      const prerequisite = await judgeTarget(root, bead_id);
      if (prerequisite.target || prerequisite.unread) {
        return !prerequisite.unread;
      }
    } catch {
      return false;
    }
    if (in_flight.has(key)) {
      return true;
    }
    in_flight.add(key);
    try {
      await openFollowupAutomatically(
        root,
        bead_id,
        {
          issue,
          originals: [],
          followup: { sources, attempt: source }
        },
        source.bead_id
      );
      return true;
    } finally {
      in_flight.delete(key);
    }
  }

  /**
   * @param {string} root
   * @param {string} bead_id
   */
  function readOnce(root, bead_id) {
    /** @type {ReturnType<typeof findPrerequisite>|undefined} */
    let found;
    return () => (found ??= findPrerequisite(root, bead_id));
  }

  /**
   * Tell a person once that a small prerequisite waits for them to queue it.
   * The reservation is durable before the notice leaves, so neither a restart
   * nor a second original repeats it, and an unconfirmed send is not retried:
   * the cards keep showing it. An unread setting reserves nothing.
   *
   * @param {string} root
   * @param {string} bead_id
   * @param {() => ReturnType<typeof findPrerequisite>} find
   */
  async function noticeDirectPlacement(root, bead_id, find) {
    const due = () => {
      const queue = deps.store.snapshot(root);
      return (
        !Object.hasOwn(queue.direct_placement_notices, bead_id) &&
        isUnplaced(queue, bead_id)
      );
    };
    if (!due()) {
      return;
    }
    const { issue, originals: found } = await find();
    if (
      !isPlaceable(issue) ||
      (await placementOf(root)) !== false ||
      (await conversationGate(root, bead_id))
    ) {
      return;
    }
    const originals = stillWaiting(bead_id, found);
    if (
      originals.length === 0 ||
      // A placement accepted during the reads above is being finished.
      !due() ||
      !deps.store.claimDirectPlacementNotice(root, bead_id).ok
    ) {
      return;
    }
    for (const workspace of new Set([
      root,
      ...originals.map((original) => original.workspace)
    ])) {
      emitQueueChanged(workspace);
    }
    await notifier.conversationConfirm({
      bead_id,
      repo: root,
      direct_placement: {
        originals: originals.map((original) => original.bead_id)
      }
    });
  }

  /**
   * Open the spec window of one prerequisite, at most once by itself. A record
   * the switch refused is the only one that may be taken back, and only for
   * the repository's own switch: a repair of a tool failure never is.
   *
   * @param {string} workspace - Where a deferred draft is observed again.
   * @param {string} root
   * @param {any} blocker
   * @param {() => ReturnType<typeof findPrerequisite>} find
   */
  async function openPrerequisite(workspace, root, blocker, find) {
    const bead_id = blocker.id;
    const record = deps.store.snapshot(root).spec_authoring_launches[bead_id];
    const reopens = specOpeningRefused(record) && repositoryOpens(root);
    if (record && !reopens) {
      deps.onDraftSettled?.({ root, bead_id });
      return;
    }
    const key = `${root}\0${bead_id}`;
    if (in_flight.has(key)) {
      return;
    }
    in_flight.add(key);
    try {
      const { target: judged, unread } = await judgeTarget(
        root,
        bead_id,
        find()
      );
      if (reopens && judged && repairsTool(bead_id, judged)) {
        return;
      }
      const until_ms =
        judged?.state === 'spec_needed'
          ? specDraftLimitAt(judged.issue, now())
          : null;
      if (until_ms !== null) {
        deps.onDraftDeferred?.({ workspace, root, blocker, until_ms });
        return;
      }
      // A failed read is no verdict: the pending wake-up stays armed.
      if (!unread) {
        deps.onDraftSettled?.({ root, bead_id });
      }
      if (!judged || judged.state !== 'spec_needed') {
        return;
      }
      /** @type {Awaited<ReturnType<typeof conversationGate>>} */
      let gate;
      try {
        gate = await conversationGate(root, bead_id);
      } catch {
        gate = refused('error');
      }
      // A first opening records an unreadable window list as its failure. A
      // taken-back one still has its record and waits for a readable list.
      if (gate && (reopens || gate.reason === 'live_conversation')) {
        return;
      }
      const target = {
        ...judged,
        originals: stillWaiting(bead_id, judged.originals)
      };
      if (target.originals.length === 0) {
        return;
      }
      const opens = opensAutomatically(root, bead_id, target);
      if (
        reopens
          ? !opens || !deps.store.reopenSpecAuthoring(root, bead_id).ok
          : !deps.store.claimSpecAuthoring(root, bead_id).ok
      ) {
        return;
      }
      let outcome;
      try {
        outcome = opens
          ? (gate ?? (await launch(root, bead_id, target, true)))
          : refused('disabled');
      } catch {
        outcome = refused('error');
      }
      deps.store.finishSpecAuthoring(root, bead_id, {
        session: outcome.session,
        reason: 'reason' in outcome ? outcome.reason : null
      });
      if (outcome.session === 'not_launched' && outcome.reason !== 'disabled') {
        deps.store.recordConversationRefusal(root, bead_id, {
          kind: 'spec_authoring',
          reason: outcome.reason || 'error'
        });
      }
      await notifier.conversationConfirm({
        bead_id,
        repo: root,
        ...outcome,
        spec_authoring: {
          originals: target.originals.map((entry) => entry.bead_id)
        }
      });
    } finally {
      in_flight.delete(key);
    }
  }

  return {
    /**
     * Observe only this settlement's interval. One unread rig or Bead cannot
     * hide targets in the other rigs, and all lookup failures share one push.
     *
     * @param {string} workspace
     * @param {SourceAttempt} source
     */
    async observeFollowups(workspace, source) {
      const { started_at, finished_at } = source;
      if (
        started_at === null ||
        finished_at === null ||
        !Number.isFinite(started_at) ||
        !Number.isFinite(finished_at) ||
        finished_at < started_at
      ) {
        return;
      }
      /** @type {Set<string>} */
      const unread = new Set();
      /** @type {unknown[]} */
      const launch_errors = [];
      /** @type {string[]} */
      let roots = [];
      try {
        roots = (
          deps.listFollowupRoots ||
          (() =>
            getAvailableWorkspaces({ strict: true }).map((entry) =>
              path.resolve(entry.path)
            ))
        )();
      } catch {
        unread.add('등록 작업 공간 목록');
      }
      await Promise.all(
        [...new Set([workspace, ...roots])].map(async (root) => {
          const candidates = await candidatesOf(root, started_at).catch(
            () => null
          );
          if (!Array.isArray(candidates)) {
            unread.add(root);
            return;
          }
          for (const issue of candidates) {
            if (
              issue.status !== 'open' ||
              issue.metadata?.route !== 'spec_backed' ||
              resolveSpecEvidence(issue).evidence !== 'none'
            ) {
              continue;
            }
            const created_at = Date.parse(issue.created_at);
            if (!Number.isFinite(created_at)) {
              unread.add(`${root} · ${issue.id}`);
              continue;
            }
            if (created_at < started_at || created_at > finished_at) {
              continue;
            }
            try {
              if (!(await observeFollowup(root, issue.id, source))) {
                unread.add(`${root} · ${issue.id}`);
              }
            } catch (err) {
              launch_errors.push(err);
            }
          }
        })
      );
      if (unread.size > 0) {
        await notifier.conversationConfirm({
          bead_id: source.bead_id,
          repo: workspace,
          followup_spec_authoring: {
            source_id: source.bead_id,
            unread: [...unread].sort()
          }
        });
      }
      if (launch_errors.length > 0) {
        throw new AggregateError(
          launch_errors,
          'Follow-up spec authoring failed'
        );
      }
    },

    /**
     * Observe after either durable prerequisite proof. A failed lookup consumes
     * nothing; a failed launch consumes the one automatic opening for this B.
     *
     * @param {{ workspace: string, blockers: any[] }} input
     */
    async observe(input) {
      for (const blocker of input.blockers) {
        try {
          const root = await ownerOf(
            {
              workspace: input.workspace,
              bead_id: '',
              blockers: [],
              attempt: null
            },
            blocker
          );
          if (!root) {
            continue;
          }
          // Both judgments share one read of the issue.
          const find = readOnce(root, blocker.id);
          try {
            await noticeDirectPlacement(root, blocker.id, find);
          } catch {
            // The notice is optional; the window judgment below is not.
          }
          await openPrerequisite(input.workspace, root, blocker, find);
        } catch {
          // Settlement and dispatch must survive unavailable rigs and tmux.
        }
      }
    },

    /**
     * Open what the switch kept closed while it was off: this workspace's own
     * prerequisites that still block something. It runs when the switch comes
     * on and when the server starts, so a stop in between loses nothing.
     * Follow-ups keep their own record and are left to the card button.
     *
     * @param {string} root
     */
    async reopenDisabled(root) {
      for (const bead_id of Object.keys(
        deps.store.snapshot(root).spec_authoring_launches
      )) {
        if (
          !specOpeningRefused(
            deps.store.snapshot(root).spec_authoring_launches[bead_id]
          )
        ) {
          continue;
        }
        try {
          await openPrerequisite(
            root,
            root,
            { id: bead_id, rig: null, status: 'open' },
            readOnce(root, bead_id)
          );
        } catch {
          // An unreadable one keeps its record for the next observation.
        }
      }
    },

    /**
     * Explicit clicks rejudge both states and bypass the automatic once record.
     *
     * @param {{ workspace: string, bead_id: string, review?: (runtime: string, mode: string) => Promise<Record<string,string>> }} input
     */
    async launchForClick(input) {
      const key = `${input.workspace}\0${input.bead_id}`;
      if (in_flight.has(key)) {
        return refused('launch_in_flight');
      }
      let reserved = false;
      function reserve() {
        in_flight.add(key);
        reserved = true;
      }
      const check = input.review;
      /** @type {typeof check} */
      const review = check
        ? async (runtime, mode) => {
            const env = await check(runtime, mode);
            if (in_flight.has(key)) {
              throw new SessionReviewReply(refused('launch_in_flight'));
            }
            // An automatic opening can start and finish while this one checks.
            if (hasLiveSession(input.workspace, input.bead_id)) {
              throw new SessionReviewReply(refused('live_conversation'));
            }
            reserve();
            return env;
          }
        : undefined;
      if (!review) {
        reserve();
      }
      try {
        const { workspace, bead_id } = input;
        const prerequisite = await judgeTarget(workspace, bead_id);
        /** @type {AuthoringTarget|null} */
        let target = prerequisite.target;
        if (!target && !prerequisite.unread) {
          const issue = await issueOf(workspace, bead_id);
          if (
            issue?.id === bead_id &&
            issue.status === 'open' &&
            issue.metadata?.route === 'spec_backed'
          ) {
            const sources = await sourcesOf(workspace, bead_id);
            if (
              sources?.length &&
              (await judgeFollowup(workspace, issue, false)).state
            ) {
              target = { issue, originals: [], followup: { sources } };
            }
          }
        }
        if (!target) {
          return refused('not_target');
        }
        const outcome =
          (await conversationGate(workspace, bead_id)) ??
          (await launch(workspace, bead_id, target, false, review));
        if (outcome.launched) {
          deps.store.markSpecAuthoringClick(workspace, bead_id);
        }
        return outcome;
      } catch (error) {
        if (error instanceof SessionReviewReply) {
          throw error;
        }
        return refused('error');
      } finally {
        if (reserved) {
          in_flight.delete(key);
        }
      }
    }
  };
}
