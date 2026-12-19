/**
 * @import {WebSocket} from 'ws'
 * @import {RequestEnvelope} from '../../app/protocol.js'
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { canonicalJson } from '../../app/data/keyed-patch.js';
import { makeError, makeOk } from '../../app/protocol.js';
import { isWorkerIneligible } from '../../app/utils/worker-eligibility.js';
import { requireBdJsonCapabilityForWorkspace } from '../bd-effect-gate.js';
import { normalizeIssueList } from '../list-adapters.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import {
  SESSION_DEFAULTS_KV_KEY,
  normalizeSessionDefaults
} from '../session-defaults.js';
import { sharedVisibleWorkspacesStore } from '../visible-workspaces-store.js';
import { assignmentInstallation } from '../worker/assignment-contract.js';
import { difficultyEvidence } from '../worker/difficulty-evidence.js';
import {
  createDifficultyRequests,
  eligibleIssues
} from '../worker/difficulty-requests.js';
import {
  difficultyBead,
  digest,
  inputRevision,
  installation,
  mergePolicy
} from '../worker/difficulty.js';
import {
  ORCHESTRATION_KEYS,
  QUICK_FIX_ORCHESTRATION_KEYS,
  execSettingEnums
} from '../worker/exec-enums.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { resolveSharedSpec } from '../worker/shared-spec.js';
import { stateHome } from '../worker/state-paths.js';
import {
  requestWorkspaceSnapshot,
  signalWorkspaceSnapshotMutation
} from '../workspace-snapshot-runtime.js';
import {
  kvGetJsonAtRoot,
  runBdInWorkspace,
  runBdJsonProjectedInWorkspace
} from './context.js';
import { cachedSessionDefaultsFor } from './monitor-handlers.js';
import { scheduleListRefresh } from './refresh.js';
import { fanout } from './worker-handlers.js';
import { targetWorkspaceOf } from './workspace-target.js';

/** @param {string} root_dir
 * @param {any} queue
 * @param {any[]} issues
 */
export function difficultyProjection(root_dir, queue, issues) {
  const coordinator = getWorkerRuntime().execPresetCoordinator;
  const presets = coordinator.snapshot();
  const session = cachedSessionDefaultsFor(root_dir).values;
  /** @type {Record<string,any>} */
  const assignments = {};
  for (const issue of issues) {
    if (
      !['open', 'in_progress'].includes(issue.status) &&
      !issue.metadata?.issue_difficulty &&
      !issue.metadata?.difficulty_manual
    ) {
      continue;
    }
    const result = coordinator.resolveForDispatch(
      root_dir,
      difficultyBead(issue),
      { queue, presets, session }
    );
    if (result.ok && result.exec.difficulty) {
      const {
        status,
        grade,
        rating_source,
        controller,
        dispatch,
        legacy,
        source,
        name,
        reason,
        mismatch,
        values,
        route
      } = result.exec.difficulty;
      assignments[issue.id] = {
        status,
        grade,
        rating_source,
        controller,
        dispatch,
        legacy,
        source,
        name,
        reason,
        mismatch,
        values,
        route
      };
    }
  }
  return {
    difficulty_supported: !!installation,
    difficulty_assignments: assignments,
    ...(assignmentInstallation() ? { assignment_version: 1 } : {})
  };
}

/** @param {string} action
 * @param {any} input
 * @returns {Promise<any>}
 */
function invokeTool(action, input) {
  if (!installation) {
    throw Error('unsupported');
  }
  const { tool } = installation;
  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      [tool, action],
      { timeout: 15000, maxBuffer: 65536 },
      (error, stdout) => {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(error || Error('invalid_response'));
        }
      }
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(input));
  });
}

/** Queue edits and verified scope changes start preparation. A projection only
 * reads the local journal, even when no selection exists yet.
 *
 * @param {string} root
 * @param {any[]} [rows]
 * @param {boolean} [all_profiles] - A global edit also affects issue-level auto pins.
 */
export function prepareAssignments(root, rows, all_profiles = false) {
  const batch = randomUUID();
  async function prepare() {
    const { execPresetCoordinator: coordinator, queueStore } =
      getWorkerRuntime();
    const queue = /** @type {any} */ (queueStore.snapshot(root));
    let issues = rows;
    if (!issues) {
      if (
        !all_profiles &&
        !['', 'quick_fix_'].some((prefix) =>
          ['runtime', 'model', 'effort'].some(
            (axis) => queue[prefix + 'orchestration_' + axis] === 'auto'
          )
        )
      ) {
        return;
      }
      const read = await requestWorkspaceSnapshot(root, 'assignment-apply');
      if (!read.ok || read.stale || !read.snapshot) {
        return;
      }
      issues = read.snapshot.all;
    }
    for (const issue of issues) {
      if (
        issue.status !== 'open' ||
        !issue.id ||
        isWorkerIneligible(issue.labels)
      ) {
        continue;
      }
      try {
        let revision = inputRevision(issue);
        if (!revision && issue.metadata?.shared_spec) {
          revision = (await resolveSharedSpec(root, issue, true)).revision;
        }
        const bead = difficultyBead(issue, revision);
        if (!['quick_fix', 'spec_backed', 'full_plan'].includes(bead.route)) {
          continue;
        }
        const planned = coordinator.resolveForDispatch(root, bead);
        if (
          !planned.ok ||
          planned.exec.difficulty?.controller?.status !== 'pending'
        ) {
          continue;
        }
        await coordinator.prepareController(root, bead, 'select', batch);
        fanout(root, queueStore.snapshot(root));
      } catch {
        // A failed optional preparation is recovered at launch for this issue.
      }
    }
  }
  void prepare().catch(() => {});
}

/** @param {string} root_dir */
async function layers(root_dir) {
  const { queueStore, execPresetCoordinator } = getWorkerRuntime();
  const read = await kvGetJsonAtRoot(root_dir, SESSION_DEFAULTS_KV_KEY);
  if (!read.ok) {
    throw Error('session_read_failed');
  }
  const session = normalizeSessionDefaults(read.value).values;
  const presets = execPresetCoordinator.snapshot();
  const queue = queueStore.snapshot(root_dir);
  const defaults = Object.fromEntries(
    [...ORCHESTRATION_KEYS, ...QUICK_FIX_ORCHESTRATION_KEYS].map((k) => [
      k,
      /** @type {any} */ (queue)[k] ?? null
    ])
  );
  const settings = digest(
    canonicalJson([
      queue.difficulty_policy || {},
      defaults,
      session,
      presets.revision
    ]) || ''
  );
  return { root_dir, settings, queue, session, presets };
}

/** @param {string} root_dir
 * @param {any} issue */
async function revisionFor(root_dir, issue) {
  if (!issue.metadata?.shared_spec) {
    return inputRevision(issue);
  }
  try {
    return (await resolveSharedSpec(root_dir, issue, true)).revision;
  } catch {
    return null;
  }
}

/** @param {any} issue
 * @param {Awaited<ReturnType<typeof layers>>} state
 * @param {string|null} [identity]
 * @param {string} [bulk]
 */
function project(issue, state, identity = inputRevision(issue), bulk) {
  const { settings, root_dir } = state;
  const revision = identity;
  const bead = difficultyBead(issue, identity);
  const resolved = getWorkerRuntime().execPresetCoordinator.resolveForDispatch(
    root_dir,
    bead,
    state
  );
  const difficulty = resolved.ok ? resolved.exec.difficulty : null;
  const { title, fields, exclusion } = difficultyEvidence(
    issue,
    bead.difficulty_input
  );
  const version = digest(
    canonicalJson([
      root_dir,
      bulk === 'monitor',
      issue.id,
      issue.status,
      issue.updated_at,
      fields,
      revision,
      issue.metadata || {},
      settings
    ]) || ''
  );
  const editable =
    !!revision &&
    !!difficulty &&
    !['unsupported', 'read_error'].includes(difficulty.status) &&
    ['open', 'in_progress'].includes(issue.status);
  const in_scope =
    editable && (!bulk || ['unrated', 'pending'].includes(difficulty.status));
  return {
    id: issue.id,
    root_dir,
    title,
    version,
    revision,
    difficulty,
    editable,
    fields: in_scope ? fields : null,
    exclusion: in_scope ? exclusion : undefined,
    mode: bead.difficulty_input.mode,
    manual: issue.metadata?.difficulty_manual,
    records: bulk ? undefined : issue.metadata?.issue_difficulty
  };
}

/** @param {boolean} visible_only */
function previewRoots(visible_only) {
  const hidden = new Set(
    visible_only ? sharedVisibleWorkspacesStore().listHidden() : []
  );
  const roots = getAvailableWorkspaces({ strict: true })
    .map((entry) => path.resolve(entry.path))
    .filter((root) => !hidden.has(root));
  return [...new Set(roots)];
}

/** @param {WebSocket} ws
 * @param {any} payload
 */
async function preview(ws, payload) {
  const { stage, root_dir } = payload;
  if (stage !== undefined) {
    if (
      payload.all !== true ||
      'id' in payload ||
      'policy' in payload ||
      !['roots', 'group'].includes(stage) ||
      (stage === 'roots'
        ? 'root_dir' in payload
        : typeof root_dir !== 'string' || !path.isAbsolute(root_dir))
    ) {
      throw Error('invalid_stage');
    }
  }
  const bulk = payload.id
    ? undefined
    : payload.all === true
      ? 'monitor'
      : 'worker';
  let roots =
    payload.all === true
      ? previewRoots(bulk === 'monitor' && !payload.policy)
      : [targetWorkspaceOf(ws, payload)];
  if (stage === 'roots') {
    return { roots };
  }
  if (stage === 'group') {
    if (!roots.includes(root_dir)) {
      return { groups: [{ root_dir, error: 'denied' }] };
    }
    roots = [root_dir];
  }
  const groups = await Promise.all(
    roots.map(async (root_dir) => {
      if (!root_dir || targetWorkspaceOf(ws, { root_dir }) !== root_dir) {
        return { root_dir, error: 'denied' };
      }
      try {
        const state = await layers(root_dir);
        if (payload.policy) {
          return {
            root_dir,
            policy: state.queue.difficulty_policy || {},
            version: state.settings,
            presets: state.presets.presets,
            efforts: execSettingEnums().orchestration_effort
          };
        }
        const result = await requestWorkspaceSnapshot(
          root_dir,
          'difficulty-preview'
        );
        if (!result.ok || result.stale || !result.snapshot) {
          throw Error('unavailable');
        }
        const rows = payload.id
          ? result.snapshot.all.filter((row) => row.id === payload.id)
          : eligibleIssues(result.snapshot.all);
        /** @type {any[]} */
        const projected = [];
        for (const issue of rows) {
          const metadata = /** @type {any} */ (issue.metadata);
          if (
            !payload.id &&
            (metadata?.issue_difficulty !== undefined ||
              metadata?.difficulty_manual !== undefined)
          ) {
            // Only a valid, non-overridden pending record needs a revision
            // check. A null revision still validates the complete history.
            const { status } = difficultyBead(issue, null).difficulty_input;
            if (status === 'read_error' || status === 'unsupported') {
              projected.push({
                root_dir,
                id: issue.id,
                title: issue.title,
                difficulty: { status },
                fields: null,
                editable: false
              });
              continue;
            }
            if (
              metadata.difficulty_manual ||
              metadata.issue_difficulty?.current?.status !== 'pending'
            ) {
              continue;
            }
          }
          const revision = await revisionFor(root_dir, issue);
          projected.push(project(issue, state, revision, bulk));
        }
        return { root_dir, rows: projected };
      } catch {
        return { root_dir, error: 'read_error' };
      }
    })
  );
  if (stage === 'group' && !previewRoots(true).includes(root_dir)) {
    return { groups: [{ root_dir, error: 'denied' }] };
  }
  return { groups };
}

/** @param {WebSocket} ws
 * @param {any} input
 */
async function change(ws, input) {
  const root_dir = targetWorkspaceOf(ws, input);
  if (!root_dir || root_dir !== input.root_dir) {
    return { status: 'denied' };
  }
  const bulk = input.action === 'submit' && input.bulk;
  if (
    input.action === 'submit' &&
    input.bulk !== undefined &&
    !['worker', 'monitor'].includes(input.bulk)
  ) {
    return { status: 'denied' };
  }
  const authorize = () =>
    ws.readyState === ws.OPEN &&
    targetWorkspaceOf(ws, input) === root_dir &&
    (bulk !== 'monitor' ||
      !sharedVisibleWorkspacesStore().listHidden().includes(root_dir));
  if (!authorize()) {
    return { status: 'denied' };
  }
  const { queueStore } = getWorkerRuntime();
  if (input.action === 'policy') {
    const state = await layers(root_dir);
    if (input.version !== state.settings || !authorize()) {
      return { status: 'changed' };
    }
    const policy = mergePolicy(
      state.queue.difficulty_policy || {},
      input.patch,
      state.presets,
      state.queue
    );
    if (!policy) {
      return { status: 'invalid' };
    }
    const result = queueStore.setDifficultyPolicy(
      root_dir,
      state.queue.revision,
      policy
    );
    if (result.ok) {
      fanout(root_dir, result.queue);
    }
    return { status: result.ok ? 'applied' : 'changed' };
  }
  if (
    typeof input.id !== 'string' ||
    !/^[\w][\w.:-]*$/u.test(input.id) ||
    typeof input.version !== 'string' ||
    typeof input.request_id !== 'string'
  ) {
    return { status: 'denied' };
  }
  const gate = await requireBdJsonCapabilityForWorkspace('write', root_dir);
  if (!gate.ok) {
    return { status: 'denied' };
  }
  async function read() {
    const response = await runBdJsonProjectedInWorkspace(
      ws,
      'show',
      ['show', input.id, '--json'],
      { cwd: input.root_dir, expected_id: input.id }
    );
    if (!response.ok) {
      throw Error('read_error');
    }
    const issue = normalizeIssueList([response.data])[0];
    const revision = await revisionFor(input.root_dir, issue);
    const state = await layers(input.root_dir);
    const row = project(issue, state, revision, input.bulk);
    if (
      input.action !== 'submit' &&
      (!revision ||
        ['unsupported', 'read_error'].includes(row.difficulty?.status) ||
        !row.difficulty)
    ) {
      throw Error('read_error');
    }
    return { ...row, issue, state };
  }
  const service = createDifficultyRequests({
    directory: path.join(stateHome(), 'bdui', 'issue-difficulty'),
    authorize,
    read,
    tool: invokeTool,
    async update(target, patch) {
      const args = ['update', target.id];
      for (const [key, value] of Object.entries(patch)) {
        args.push(
          ...(value === null
            ? ['--unset-metadata', key]
            : ['--set-metadata-json', key + '=' + JSON.stringify(value)])
        );
      }
      if (!authorize()) {
        return;
      }
      await runBdInWorkspace(ws, [...args, '--json'], { cwd: root_dir });
      signalWorkspaceSnapshotMutation(root_dir);
      scheduleListRefresh('mutation', root_dir);
    }
  });
  if (input.action === 'stop') {
    return service.stop(input);
  }
  if (input.action === 'manual' || input.action === 'apply') {
    const applied = await service.apply(input, input.action === 'manual');
    if (applied.status === 'applied') {
      void read()
        .then(({ issue }) => prepareAssignments(root_dir, [issue]))
        .catch(() => {});
    }
    return applied;
  }
  if (!['lookup', 'submit'].includes(input.action)) {
    return { status: 'denied' };
  }
  const result =
    input.action === 'lookup'
      ? await service.lookup(input)
      : await service.submit(input);
  if (result.status === 'rated' && result.record) {
    const { issue, state, version, revision } = await read();
    if (input.version !== version) {
      return { status: 'changed' };
    }
    const metadata = {
      .../** @type {any} */ (issue.metadata),
      issue_difficulty: {
        schema_version: 1,
        current: result.record,
        history: []
      }
    };
    delete metadata.difficulty_manual;
    return {
      ...result,
      proposed: project({ ...issue, metadata }, state, revision).difficulty
    };
  }
  return result;
}

/** @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleDifficulty(ws, req) {
  try {
    const input = /** @type {any} */ (req.payload || {});
    const result = !installation
      ? { status: 'unsupported' }
      : req.type === 'difficulty-preview'
        ? await preview(ws, input)
        : await change(ws, input);
    ws.send(JSON.stringify(makeOk(req, result)));
  } catch {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          '판정 상태를 확인할 수 없습니다. 다시 조회해 주세요.'
        )
      )
    );
  }
}
