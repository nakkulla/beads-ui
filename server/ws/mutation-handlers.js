/**
 * @import { WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 */
import path from 'node:path';
import { makeError, makeOk } from '../../app/protocol.js';
import { resolveExecutionSettings } from '../../app/utils/execution-defaults.js';
import {
  SESSION_DEFAULTS_KV_KEY,
  normalizeSessionDefaults
} from '../session-defaults.js';
import { sharedVisibleWorkspacesStore } from '../visible-workspaces-store.js';
import { recheckWorkerExecAccount } from '../worker/attach.js';
import { beadDeferLockKey } from '../worker/bead-defer.js';
import {
  ACCOUNT_KEYS,
  AUTO_LITERAL,
  execSettingEnums,
  sessionDefaultEnums,
  splitAgyWorkflowModels,
  unsupportedReviewReplacement,
  validateExecSpeeds,
  validateImplSettings,
  validateOrchestrationPin
} from '../worker/exec-enums.js';
import { projectExecutionDefaults } from '../worker/execution-defaults.js';
import { emitQueueChanged } from '../worker/queue-events.js';
import { runtimeCatalog } from '../worker/runner/index.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import {
  getConnWorkspace,
  getGitUserNameInWorkspace,
  kvGetJsonInWorkspace,
  log,
  readbackFailureDetail,
  runBdInWorkspace,
  runBdJsonProjectedInWorkspace
} from './context.js';
import { triggerMutationRefreshOnce } from './refresh.js';
import { recalibrateSerialLaneAfterDepAdd } from './worker-handlers.js';
import { targetWorkspaceOf } from './workspace-target.js';

const UPDATE_STATUS_ALLOWED = new Set([
  'open',
  'in_progress',
  'deferred',
  'resolved',
  'closed'
]);

/** The `use_defer_dialog` refusal text (UI-0d9i §3.6). */
const USE_DEFER_DIALOG =
  '보류는 이슈 상세 또는 보관 행에서 지정하세요. 되살리려면 상세에서 open을 선택하거나 Worker 탭을 이용하세요.';

/**
 * Resolve an optional dependency-mutation root. Explicit roots must be both
 * registered and visible; absence preserves the connection-workspace path
 * exactly (UI-2gi1 §6.6).
 *
 * @param {WebSocket} ws
 * @param {Record<string, unknown>} payload
 * @returns {{ root_dir: string, explicit: boolean }|null}
 */
function dependencyTargetOf(ws, payload) {
  const explicit = Object.hasOwn(payload, 'root_dir');
  if (
    explicit &&
    (typeof payload.root_dir !== 'string' || payload.root_dir.length === 0)
  ) {
    return null;
  }
  const root_dir = targetWorkspaceOf(ws, payload);
  if (root_dir === null) {
    return null;
  }
  if (explicit) {
    try {
      const hidden = new Set(
        sharedVisibleWorkspacesStore()
          .listHidden()
          .map((entry) => path.resolve(entry))
      );
      if (hidden.has(root_dir)) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return { root_dir, explicit };
}

/**
 * Refresh every target-root projection affected by a dependency write. Each
 * trigger fails quiet so a successful bd response stays successful
 * (UI-2gi1 §6.6).
 *
 * Runs REGARDLESS of the readback outcome: the edge is already durable, and no
 * other event observes a dependency change, so a readback hiccup would leave
 * the stale projection standing until a cache TTL expires with nothing left to
 * correct it. The trigger set itself stays scoped to an explicit root, where
 * the connection's own refresh cannot reach (§6.6).
 *
 * @param {string} root_dir
 */
function refreshDependencyTarget(root_dir) {
  if (root_dir.length === 0) {
    return;
  }
  try {
    getWorkerRuntime().runnableCache.invalidate(root_dir);
  } catch {
    // ignore
  }
  try {
    getWorkerRuntime().runnableCache.refresh(root_dir);
  } catch {
    // ignore
  }
  try {
    emitQueueChanged(root_dir);
  } catch {
    // ignore
  }
}

/**
 * The authoritative `bd show` record for the bead whose blocker set changed.
 *
 * `view_id` addresses whatever row the CLIENT is looking at, which is not
 * necessarily the dependent bead. The decoration caches key off the record's
 * own id, so a `view_id` readback refreshes the wrong bead's blocker list.
 *
 * @param {WebSocket} ws
 * @param {{ root_dir: string, explicit: boolean }} target
 * @param {string} bead_id - The dependent bead (`a`).
 * @param {string} view_id - The id the primary readback already used.
 * @param {unknown} primary - That readback's data, or null when it failed.
 * @returns {Promise<unknown>}
 */
async function dependentReadback(ws, target, bead_id, view_id, primary) {
  if (view_id === bead_id) {
    return primary;
  }
  try {
    const dependent = await runBdJsonProjectedInWorkspace(
      ws,
      'show',
      ['show', bead_id, '--json'],
      target.explicit
        ? { expected_id: bead_id, cwd: target.root_dir }
        : { expected_id: bead_id }
    );
    return dependent.ok === true ? dependent.data : primary;
  } catch {
    // Best-effort: the client reply does not depend on this second read.
    return primary;
  }
}

/**
 * Push a successful dependency readback into the blocker-id decoration cache so
 * the chip a `dep-remove` just retired stops rendering immediately instead of
 * waiting out the partial cache's TTL (UI-2gi1 §6.5).
 *
 * @param {string} root_dir
 * @param {unknown} readback
 */
function refreshDependencyDecoration(root_dir, readback) {
  if (root_dir.length === 0 || !readback) {
    return;
  }
  try {
    getWorkerRuntime().titleCache.refreshFromIssue(root_dir, readback);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleUpdateAssignee(ws, req) {
  const { id, assignee } = /** @type {any} */ (req.payload || {});
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof assignee !== 'string'
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { id: string, assignee: string }'
        )
      )
    );
    return;
  }
  // Pass empty string to clear assignee when requested
  const res = await runBdInWorkspace(ws, [
    'update',
    id,
    '--assignee',
    assignee
  ]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * Allowed values per exec-preference key for the per-bead edit surface: the
 * three orchestration keys PLUS the 12 SESSION keys.
 *
 * The session half comes from {@link sessionDefaultEnums}, which is the same
 * table the `bd kv` layer validates against — a Bead pin and a workspace default
 * must accept exactly the same vocabulary, or a value that is settable globally
 * could not be pinned (and vice versa). That is what brings `impl_dispatch`,
 * `impl_speed`, both `workflow_mode` values, and the `auto` literal on
 * `impl_model`/`impl_effort` into this surface.
 *
 * Built per call, not per module load: both tables are catalog-derived and the
 * catalog is read from `config.toml` at first use.
 *
 * @returns {Record<string, ReadonlyArray<string>>}
 */
function execSettingEnumsForBead() {
  return { ...execSettingEnums(), ...sessionDefaultEnums() };
}

/**
 * Build the `bd update` argv for a single exec-setting change.
 *
 * Every per-bead session-key editor is THREE-STATE (spec §E): an explicit value
 * is written as a literal and only the empty value — the editor's `(기본)`
 * choice — removes the key. `workflow_mode=standard` is therefore a literal
 * write, not a deletion: `Bead metadata > bd kv` requires a bead to be able to
 * override a `fast_track` workspace default, which a deletion cannot express.
 *
 * @param {string} id
 * @param {string} key
 * @param {string} value
 * @returns {string[]}
 */
export function buildExecSettingsArgs(id, key, value) {
  if (value === '') {
    return ['update', id, '--unset-metadata', key];
  }
  return ['update', id, '--set-metadata', `${key}=${value}`];
}

/**
 * Build one atomic implementation-target update. The three coupled metadata
 * values must never be written as independent mutations: an exact model only
 * has meaning with its runtime and legal effort.
 *
 * @param {string} id
 * @param {{ impl_runtime: string, impl_model: string, impl_effort: string }} target
 * @returns {string[]}
 */
export function buildImplTargetArgs(id, target) {
  /** @type {string[]} */
  const args = ['update', id];
  for (const key of /** @type {const} */ ([
    'impl_runtime',
    'impl_model',
    'impl_effort'
  ])) {
    const value = target[key];
    if (value) {
      args.push('--set-metadata', `${key}=${value}`);
    } else {
      args.push('--unset-metadata', key);
    }
  }
  return args;
}

/**
 * Validate an exec-setting mutation. Returns null when valid, else an error
 * message. `standard`/empty values are always valid (they map to unset).
 *
 * @param {string} key
 * @param {string} value
 * @returns {string | null}
 */
function validateExecSetting(key, value) {
  if (/^(?:(?:claude|codex|agy)_)?(?:spec|plan)_review_/.test(key)) {
    return `unknown exec-setting key: ${key}`;
  }
  if (ACCOUNT_KEYS.includes(key)) {
    if (value === '') {
      return null;
    }
    if (value.length > 256 || /\s/.test(value)) {
      return `invalid value for ${key}: ${value}`;
    }
    return null;
  }
  const enums = execSettingEnumsForBead();
  if (!Object.prototype.hasOwnProperty.call(enums, key)) {
    return `unknown exec-setting key: ${key}`;
  }
  // An EXACT implementation target is coupled: a model only has meaning with
  // its runtime and a legal effort, so both setting and CLEARING one leg must
  // go through the atomic group write — clearing `impl_runtime` alone would
  // orphan an exact model. `auto` on `impl_model`/`impl_effort` is outside that
  // coupling: it names a selector STATE rather than a catalog model or effort,
  // so it is an ordinary literal. `impl_runtime` is not exempt even at `auto` —
  // the provider axis moves only through the atomic `update-impl-target` write.
  if (
    LINKED_IMPL_KEYS.includes(key) &&
    !(value === AUTO_LITERAL && key !== 'impl_runtime')
  ) {
    return 'implementation target must be updated with update-impl-target';
  }
  if (value === '') {
    return null; // `(기본)` — the ONLY per-bead deletion
  }
  const allowed = enums[key];
  if (!allowed.includes(value)) {
    return `invalid value for ${key}: ${value}`;
  }
  return null;
}

/** The three coupled implementation keys, written atomically when exact. */
const LINKED_IMPL_KEYS = ['impl_runtime', 'impl_model', 'impl_effort'];

/**
 * Drop the `auto` literals of `impl_model`/`impl_effort` before a catalog
 * coherence check — there `auto` is the selector's model/auto · effort/auto
 * state and feeding it to {@link validateImplSettings} would read as an unknown
 * model. `impl_runtime='auto'` is KEPT: it is a legal runtime value the
 * validator needs in order to check an exact model and its effort.
 *
 * @param {Record<string, string>} target
 * @returns {Record<string, string>}
 */
function exactImplValues(target) {
  /** @type {Record<string, string>} */
  const exact = {};
  for (const [key, value] of Object.entries(target)) {
    if (!value) {
      continue;
    }
    if (value === AUTO_LITERAL && key !== 'impl_runtime') {
      continue;
    }
    exact[key] = value;
  }
  return exact;
}

/**
 * Check the effective tuple before a Bead model or speed write.
 *
 * @param {WebSocket} ws
 * @param {string} id
 * @param {Record<string, string>} patch
 * @returns {Promise<string|null>}
 */
async function beadSpeedWriteError(ws, id, patch) {
  let before;
  try {
    before = await runBdJsonProjectedInWorkspace(
      ws,
      'show',
      ['show', id, '--json'],
      { expected_id: id }
    );
  } catch {
    return 'failed to read execution settings';
  }
  if (!before.ok) {
    return 'failed to read execution settings';
  }
  const metadata = { ...before.data.metadata };
  if (unsupportedReviewReplacement(metadata, Object.keys(patch))) {
    return '저장된 자동 리뷰 설정을 지원하는 설치가 필요합니다.';
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value) {
      metadata[key] = value;
    } else {
      delete metadata[key];
    }
  }
  const root_dir = targetWorkspaceOf(ws, {});
  const global = root_dir
    ? await kvGetJsonInWorkspace(ws, SESSION_DEFAULTS_KV_KEY)
    : { ok: true, value: undefined };
  if (!global.ok) {
    return 'failed to read execution defaults';
  }
  const queue = root_dir
    ? getWorkerRuntime().queueStore.snapshot(root_dir)
    : {};
  const catalog = runtimeCatalog();
  const rows = resolveExecutionSettings({
    pin: metadata,
    global: { ...normalizeSessionDefaults(global.value).values, ...queue },
    runner_catalog: catalog,
    execution_defaults: projectExecutionDefaults(catalog),
    route: metadata.route || null
  });
  if (Object.keys(patch).some((key) => key.startsWith('orchestration_'))) {
    const active = /** @type {any} */ (queue);
    const prefix = metadata.route === 'quick_fix' ? 'quick_fix_' : '';
    const fields = Object.fromEntries(
      ['runtime', 'model', 'effort'].map((axis) => {
        const key = 'orchestration_' + axis;
        return [
          key,
          metadata[key] || active[prefix + key] || active[key] || undefined
        ];
      })
    );
    const check = validateOrchestrationPin(fields, { catalog });
    if (!check.ok) {
      return check.reason;
    }
  }
  const result = validateExecSpeeds(
    Object.fromEntries(
      Object.entries(rows).map(([name, row]) => [name, row.value])
    ),
    catalog
  );
  return result.ok ? null : result.reason;
}

/**
 * Save a single preference or a sparse controller draft in one bd update.
 * Only an empty string clears a pin. Omitted fields are never written.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleUpdateExecSettings(ws, req) {
  log('update-exec-settings');
  const { id, key, value, controller } = /** @type {any} */ (req.payload || {});
  const grouped = controller !== undefined;
  if (
    typeof id !== 'string' ||
    !id.length ||
    (grouped
      ? key !== undefined ||
        value !== undefined ||
        !controller ||
        typeof controller !== 'object' ||
        Array.isArray(controller) ||
        !Object.keys(controller).length ||
        Object.entries(controller).some(
          ([name, token]) =>
            ![
              'orchestration_runtime',
              'orchestration_model',
              'orchestration_effort'
            ].includes(name) || typeof token !== 'string'
        )
      : typeof key !== 'string' || typeof value !== 'string')
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'Expected one setting or a controller draft'
        )
      )
    );
    return;
  }
  /** @type {Record<string,string>} */
  const patch = grouped ? controller : { [key]: value };
  const args = ['update', id];
  for (const [name, token] of Object.entries(patch)) {
    const invalid = validateExecSetting(name, token);
    if (invalid) {
      ws.send(JSON.stringify(makeError(req, 'bad_request', invalid)));
      return;
    }
    args.push(...buildExecSettingsArgs(id, name, token).slice(2));
  }
  if (
    grouped ||
    key === 'orchestration_effort' ||
    (key === 'impl_review_effort' &&
      !execSettingEnums().impl_review_effort.includes('auto')) ||
    /^(orchestration|impl|spec_review|plan_review|impl_review)_(model|runtime|speed)$/.test(
      key
    )
  ) {
    const speed_error = await beadSpeedWriteError(ws, id, patch);
    if (speed_error) {
      ws.send(JSON.stringify(makeError(req, 'bad_request', speed_error)));
      return;
    }
  }
  const res = await runBdInWorkspace(ws, args);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  if (ACCOUNT_KEYS.includes(key)) {
    const root_dir = getConnWorkspace(ws)?.root_dir;
    if (root_dir) {
      void recheckWorkerExecAccount(root_dir, id).catch((err) => {
        log('worker account recheck failed for %s: %o', id, err);
      });
    }
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  if (grouped || key.startsWith('orchestration_')) {
    const root = targetWorkspaceOf(ws, {});
    if (root) {
      void import('./difficulty-handlers.js')
        .then(({ prepareAssignments }) =>
          prepareAssignments(root, [shown.data])
        )
        .catch(() => {});
    }
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * Atomically set/unset the linked implementation runtime/model/effort target
 * and return exactly one authoritative `bd show --json` readback.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleUpdateImplTarget(ws, req) {
  log('update-impl-target');
  const { id, impl_runtime, impl_model, impl_effort, orchestration_runtime } =
    /** @type {any} */ (req.payload || {});
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof impl_runtime !== 'string' ||
    typeof impl_model !== 'string' ||
    typeof impl_effort !== 'string'
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { id, impl_runtime, impl_model, impl_effort }'
        )
      )
    );
    return;
  }
  // A chosen agy id is pinned as the contract's (family, effort) pair
  // (agy-runtime §3.3), so the split runs before every check below.
  const split = splitAgyWorkflowModels({
    impl_runtime,
    impl_model,
    impl_effort
  });
  if (!split.ok) {
    ws.send(JSON.stringify(makeError(req, 'bad_request', split.reason)));
    return;
  }
  const target =
    /** @type {{ impl_runtime: string, impl_model: string, impl_effort: string }} */ (
      split.settings
    );
  // Coherence is judged over the EXACT values only: `auto` names a selector
  // state, not a catalog model or effort, so it neither constrains nor is
  // constrained by the runtime (spec §A `impl_model`/`impl_effort` auto).
  const coherence = validateImplSettings(exactImplValues(target), {
    ...(typeof orchestration_runtime === 'string'
      ? { controller_runtime: orchestration_runtime }
      : {})
  });
  if (!coherence.ok) {
    ws.send(JSON.stringify(makeError(req, 'bad_request', coherence.reason)));
    return;
  }
  const speed_error = await beadSpeedWriteError(ws, id, target);
  if (speed_error) {
    ws.send(JSON.stringify(makeError(req, 'bad_request', speed_error)));
    return;
  }
  const res = await runBdInWorkspace(ws, buildImplTargetArgs(id, target));
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  let shown;
  try {
    shown = await runBdJsonProjectedInWorkspace(
      ws,
      'show',
      ['show', id, '--json'],
      {
        expected_id: id
      }
    );
  } catch (err) {
    triggerMutationRefreshOnce(ws);
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          err instanceof Error ? err.message : String(err),
          readbackFailureDetail('bd_readback_threw')
        )
      )
    );
    return;
  }
  if (shown.ok !== true) {
    triggerMutationRefreshOnce(ws);
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  triggerMutationRefreshOnce(ws);
}

/**
 * Workflow metadata enum keys editable from the detail panel
 * (worker-autorun-policy §6). Same unset convention as exec settings: an
 * empty value removes the key (absence = derived/default at read time).
 */
const WORKFLOW_META_ENUMS = {
  route: ['quick_fix', 'spec_backed', 'full_plan']
};

/**
 * Set or unset one of the workflow metadata enum keys (route) via
 * `bd update --set-metadata` / `--unset-metadata`, replying with the fresh
 * `bd show` readback (worker-autorun-policy §6).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleUpdateWorkflowMeta(ws, req) {
  log('update-workflow-meta');
  const { id, key, value } = /** @type {any} */ (req.payload || {});
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof key !== 'string' ||
    typeof value !== 'string'
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { id: string, key: string, value: string }'
        )
      )
    );
    return;
  }
  const allowed = /** @type {Record<string, string[]>} */ (WORKFLOW_META_ENUMS)[
    key
  ];
  if (!allowed) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', `unknown workflow-meta key: ${key}`)
      )
    );
    return;
  }
  if (value !== '' && !allowed.includes(value)) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', `invalid value for ${key}: ${value}`)
      )
    );
    return;
  }
  const args =
    value === ''
      ? ['update', id, '--unset-metadata', key]
      : ['update', id, '--set-metadata', `${key}=${value}`];
  const res = await runBdInWorkspace(ws, args);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleUpdateStatus(ws, req) {
  log('update-status');
  const { id, status } = /** @type {any} */ (req.payload);
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof status !== 'string' ||
    !UPDATE_STATUS_ALLOWED.has(status)
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          "payload requires { id: string, status: 'open'|'in_progress'|'deferred'|'resolved'|'closed' }"
        )
      )
    );
    return;
  }
  // `deferred` is entered and left only through the dedicated defer/revive ops
  // (UI-0d9i §3.6), which carry the contract's reason, dependent edges and
  // origin check. The current status is read first so a deferred issue cannot
  // be moved out of it here either; an unreadable one writes nothing.
  if (status === 'deferred') {
    ws.send(
      JSON.stringify(makeError(req, 'use_defer_dialog', USE_DEFER_DIALOG))
    );
    return;
  }
  // The read, the write and the readback hold the Bead's defer lock — the
  // one a [보류로 전환] holds through its `bd defer` — so a late status change
  // cannot read the pre-defer status and then overwrite a just-landed
  // `deferred` (UI-0d9i §3.6). The key is this connection's workspace, the
  // same one a Worker op without `root_dir` names.
  const release = await getWorkerRuntime().locks.acquire(
    beadDeferLockKey(targetWorkspaceOf(ws, {}) ?? '', id)
  );
  try {
    await updateStatusHeld(ws, req, id, status);
  } finally {
    release();
  }
}

/**
 * The read, write and readback of {@link handleUpdateStatus}, run with the
 * Bead's defer lock held.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {string} id
 * @param {string} status
 */
async function updateStatusHeld(ws, req, id, status) {
  const current = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    { expected_id: id }
  );
  if (current.ok !== true) {
    ws.send(JSON.stringify(makeError(req, 'bd_error', current.error.message)));
    return;
  }
  if (current.data?.status === 'deferred') {
    ws.send(
      JSON.stringify(makeError(req, 'use_defer_dialog', USE_DEFER_DIALOG))
    );
    return;
  }
  const res = await runBdInWorkspace(ws, ['update', id, '--status', status]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  // After mutation, refresh active subscriptions once (watcher or timeout)
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleUpdatePriority(ws, req) {
  log('update-priority');
  const { id, priority } = /** @type {any} */ (req.payload);
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof priority !== 'number' ||
    priority < 0 ||
    priority > 4
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { id: string, priority: 0..4 }'
        )
      )
    );
    return;
  }
  const res = await runBdInWorkspace(ws, [
    'update',
    id,
    '--priority',
    String(priority)
  ]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleEditText(ws, req) {
  log('edit-text');
  const { id, field, value } = /** @type {any} */ (req.payload);
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    (field !== 'title' &&
      field !== 'description' &&
      field !== 'acceptance' &&
      field !== 'notes' &&
      field !== 'design') ||
    typeof value !== 'string'
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          "payload requires { id: string, field: 'title'|'description'|'acceptance'|'notes'|'design', value: string }"
        )
      )
    );
    return;
  }
  // Map UI fields to bd CLI flags
  // title       → --title
  // description → --description
  // acceptance  → --acceptance-criteria
  // notes       → --notes
  // design      → --design
  const flag =
    field === 'title'
      ? '--title'
      : field === 'description'
        ? '--description'
        : field === 'acceptance'
          ? '--acceptance-criteria'
          : field === 'notes'
            ? '--notes'
            : '--design';
  const res = await runBdInWorkspace(ws, ['update', id, flag, value]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleCreateIssue(ws, req) {
  log('create-issue');
  const { title, type, priority, description } = /** @type {any} */ (
    req.payload || {}
  );
  if (typeof title !== 'string' || title.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { title: string, ... }')
      )
    );
    return;
  }
  const args = ['create', title];
  if (
    typeof type === 'string' &&
    (type === 'bug' ||
      type === 'feature' ||
      type === 'task' ||
      type === 'epic' ||
      type === 'chore')
  ) {
    args.push('-t', type);
  }
  if (typeof priority === 'number' && priority >= 0 && priority <= 4) {
    args.push('-p', String(priority));
  }
  if (typeof description === 'string' && description.length > 0) {
    args.push('-d', description);
  }
  const res = await runBdInWorkspace(ws, args);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  // Reply with a minimal ack
  ws.send(JSON.stringify(makeOk(req, { created: true })));
  // Refresh active subscriptions once (watcher or timeout)
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleDepAdd(ws, req) {
  const payload = /** @type {Record<string, unknown>} */ (req.payload || {});
  const { a, b, view_id } = /** @type {any} */ (payload);
  if (
    typeof a !== 'string' ||
    a.length === 0 ||
    typeof b !== 'string' ||
    b.length === 0
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { a: string, b: string }'
        )
      )
    );
    return;
  }
  const target = dependencyTargetOf(ws, payload);
  if (target === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'root_dir must name a visible registered workspace'
        )
      )
    );
    return;
  }
  const res = target.explicit
    ? await runBdInWorkspace(ws, ['dep', 'add', a, b], {
        cwd: target.root_dir
      })
    : await runBdInWorkspace(ws, ['dep', 'add', a, b]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const id = typeof view_id === 'string' && view_id.length > 0 ? view_id : a;
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    target.explicit
      ? { expected_id: id, cwd: target.root_dir }
      : { expected_id: id }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
  } else {
    ws.send(JSON.stringify(makeOk(req, shown.data)));
  }
  const recalibration_readback = await dependentReadback(
    ws,
    target,
    a,
    id,
    shown.ok === true ? shown.data : null
  );
  try {
    recalibrateSerialLaneAfterDepAdd(
      target.root_dir,
      a,
      b,
      recalibration_readback
    );
  } catch {
    // ignore
  }
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
  if (target.explicit) {
    refreshDependencyTarget(target.root_dir);
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleDepRemove(ws, req) {
  const payload = /** @type {Record<string, unknown>} */ (req.payload || {});
  const { a, b, view_id } = /** @type {any} */ (payload);
  if (
    typeof a !== 'string' ||
    a.length === 0 ||
    typeof b !== 'string' ||
    b.length === 0
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { a: string, b: string }'
        )
      )
    );
    return;
  }
  const target = dependencyTargetOf(ws, payload);
  if (target === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'root_dir must name a visible registered workspace'
        )
      )
    );
    return;
  }
  const res = target.explicit
    ? await runBdInWorkspace(ws, ['dep', 'remove', a, b], {
        cwd: target.root_dir
      })
    : await runBdInWorkspace(ws, ['dep', 'remove', a, b]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const id = typeof view_id === 'string' && view_id.length > 0 ? view_id : a;
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    target.explicit
      ? { expected_id: id, cwd: target.root_dir }
      : { expected_id: id }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
  } else {
    ws.send(JSON.stringify(makeOk(req, shown.data)));
  }
  // Removal has no lane recalibration — dropping a constraint leaves the
  // existing order valid — but the retired blocker id must leave the partial
  // decoration cache, or its 🔒 chip outlives the edge (UI-2gi1 §6.5).
  refreshDependencyDecoration(
    target.root_dir,
    await dependentReadback(
      ws,
      target,
      a,
      id,
      shown.ok === true ? shown.data : null
    )
  );
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
  if (target.explicit) {
    refreshDependencyTarget(target.root_dir);
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleLabelAdd(ws, req) {
  const { id, label } = /** @type {any} */ (req.payload || {});
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof label !== 'string' ||
    label.trim().length === 0
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { id: string, label: non-empty string }'
        )
      )
    );
    return;
  }
  const res = await runBdInWorkspace(ws, ['label', 'add', id, label.trim()]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleLabelRemove(ws, req) {
  const { id, label } = /** @type {any} */ (req.payload || {});
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof label !== 'string' ||
    label.trim().length === 0
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { id: string, label: non-empty string }'
        )
      )
    );
    return;
  }
  const res = await runBdInWorkspace(ws, ['label', 'remove', id, label.trim()]);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    {
      expected_id: id
    }
  );
  if (shown.ok !== true) {
    // The write already landed; replaying it could apply the change twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          shown.error.message,
          readbackFailureDetail(shown.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, shown.data)));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleGetComments(ws, req) {
  const { id } = /** @type {any} */ (req.payload || {});
  if (typeof id !== 'string' || id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { id: string }')
      )
    );
    return;
  }
  const res = await runBdJsonProjectedInWorkspace(
    ws,
    'comments',
    ['comments', id, '--json'],
    { expected_issue_id: id }
  );
  if (res.ok !== true) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bd_error', res.error.message, {
          reason: res.error.code
        })
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, res.data)));
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleAddComment(ws, req) {
  const { id, text } = /** @type {any} */ (req.payload || {});
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof text !== 'string' ||
    text.trim().length === 0
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { id: string, text: non-empty string }'
        )
      )
    );
    return;
  }

  // Get git user name for author attribution
  const author = await getGitUserNameInWorkspace(ws);
  const args = ['comment', id, text.trim()];
  if (author) {
    args.push('--actor', author);
  }

  const res = await runBdInWorkspace(ws, args);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_error', res.stderr || 'bd failed'))
    );
    return;
  }

  // Return updated comments list
  const comments = await runBdJsonProjectedInWorkspace(
    ws,
    'comments',
    ['comments', id, '--json'],
    { expected_issue_id: id }
  );
  if (comments.ok !== true) {
    // The comment write already landed, so a readback failure must not read as
    // a retryable write: replaying it would post the comment twice.
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bd_readback_failed',
          comments.error.message,
          readbackFailureDetail(comments.error.code)
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, comments.data)));
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleDeleteIssue(ws, req) {
  const { id } = /** @type {any} */ (req.payload || {});
  if (typeof id !== 'string' || id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { id: string }')
      )
    );
    return;
  }
  const res = await runBdInWorkspace(ws, ['delete', id, '--force']);
  if (res.code !== 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bd_error', res.stderr || 'bd delete failed')
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, { deleted: true, id })));
  try {
    triggerMutationRefreshOnce(ws);
  } catch {
    // ignore
  }
}
