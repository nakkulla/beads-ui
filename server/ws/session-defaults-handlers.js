/**
 * The workspace `bd kv` channels (two keys): session defaults and exec account
 * defaults. They share `kvTargetOf`/`readKv`/`writeKv`, which are key-argued,
 * so the per-repo `root_dir` targeting is written once for both.
 *
 * Both writes are strict: an out-of-vocabulary edit is refused before bd is
 * touched, and every failure (bd write, readback mismatch) reaches the client
 * as an error so the dialog can keep the user's edit state (spec §F).
 *
 * The two READS differ by design. Session defaults are fail-quiet — an absent
 * key or a broken value yields an empty layer plus warnings. Accounts report a
 * three-state layer instead (UI-d3cb §3/§4), because `unusable` decides which
 * account's tokens a launch spends and must reach the screen as a fact rather
 * than as "no default". Only a bd read failure is an error response.
 *
 * @import { WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 */
import { makeError, makeOk } from '../../app/protocol.js';
import {
  SESSION_DEFAULTS_KV_KEY,
  isHttpOriginValue,
  mergeSessionDefaults,
  normalizeSessionDefaults,
  validateSessionDefaultsPatch
} from '../session-defaults.js';
import { commonSet, resolveWorkerUrl } from '../worker-url.js';
import { tickWorkerQueue } from '../worker/attach.js';
import {
  APPLIES_TO_VALUES,
  QUICK_FIX_LANE_MAP,
  validateExecSpeeds,
  validateImplSettings
} from '../worker/exec-enums.js';
import { APPLIED_PRESET_FIELDS } from '../worker/queue-store.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { specAuthoringSwitch } from '../worker/spec-authoring.js';
import {
  WORKSPACE_ACCOUNTS_KV_KEY,
  mergeWorkspaceAccounts,
  normalizeWorkspaceAccounts,
  validateWorkspaceAccountsPatch
} from '../workspace-accounts.js';
import {
  kvGetJsonAtRoot,
  kvGetJsonInWorkspace,
  kvSetJsonAtRoot,
  kvSetJsonInWorkspace,
  log,
  readbackFailureDetail
} from './context.js';
import {
  invalidateSessionDefaults,
  invalidateWorkspaceAccounts
} from './monitor-handlers.js';
import { startPhase, submitResponse } from './request-timing.js';
import {
  pendingSettingsWrite,
  settingsRevision,
  writeSettings
} from './settings-revision.js';
import { recordFollowupPlacement } from './worker-handlers.js';
import { targetWorkspaceOf } from './workspace-target.js';

/**
 * @param {WebSocket} ws
 * @param {import('../../app/protocol.js').ReplyEnvelope} reply
 */
function sendReply(ws, reply) {
  submitResponse(reply.ok, () => ws.send(JSON.stringify(reply)));
}

/**
 * The quick_fix lane as a dispatch reads it: its own keys over the general
 * ones. A general speed under a quick_fix model or runtime was chosen for the
 * general target, so the lane drops it where its own target does not support
 * it — a speed applies only where supported (UI-kjb1r).
 *
 * @param {Record<string, unknown>} values - Normalized kv values.
 * @returns {Record<string, unknown>}
 */
function quickFixLaneValues(values) {
  /** @type {Record<string, unknown>} */
  const lane = { ...values };
  for (const [key, storage_key] of Object.entries(QUICK_FIX_LANE_MAP)) {
    if (Object.hasOwn(values, storage_key)) {
      lane[key] = values[storage_key];
    }
  }
  const lane_map = /** @type {Record<string, string>} */ (QUICK_FIX_LANE_MAP);
  for (const prefix of ['orchestration', 'impl', 'impl_review']) {
    const speed_key = `${prefix}_speed`;
    if (
      Object.hasOwn(values, lane_map[speed_key]) ||
      !Object.hasOwn(lane, speed_key)
    ) {
      continue;
    }
    const targets = [`${prefix}_model`, `${prefix}_runtime`].filter((key) =>
      Object.hasOwn(lane_map, key)
    );
    if (!targets.some((key) => Object.hasOwn(values, lane_map[key]))) {
      continue;
    }
    /** @type {Record<string, unknown>} */
    const leg = { [speed_key]: lane[speed_key] };
    for (const key of targets) {
      if (Object.hasOwn(lane, key)) {
        leg[key] = lane[key];
      }
    }
    if (!validateExecSpeeds(leg).ok) {
      delete lane[speed_key];
    }
  }
  return lane;
}

/**
 * Resolve which workspace's kv this request addresses (UI-eey2 §9.5).
 *
 * `root_dir` is optional and validated against the registry allow list; absent
 * keeps the connection's workspace AND the connection-addressed kv helpers, so
 * a client that never sends the field observes no behaviour change at all.
 *
 * @param {WebSocket} ws
 * @param {unknown} payload
 * @returns {{ ok: true, root: string, explicit: boolean }|{ ok: false }}
 */
function kvTargetOf(ws, payload) {
  const raw = /** @type {any} */ (payload || {}).root_dir;
  const explicit = raw !== undefined && raw !== null;
  const root = targetWorkspaceOf(ws, payload);
  if (root === null) {
    return { ok: false };
  }
  return { ok: true, root, explicit };
}

/**
 * @param {WebSocket} ws
 * @param {{ root: string, explicit: boolean }} target
 * @param {string} key
 * @param {boolean} panel
 */
function readKv(ws, target, key, panel) {
  return target.explicit
    ? kvGetJsonAtRoot(target.root, key, panel)
    : kvGetJsonInWorkspace(ws, key, panel);
}

/**
 * @param {WebSocket} ws
 * @param {{ root: string, explicit: boolean }} target
 * @param {string} key
 * @param {Record<string, unknown>} value
 */
function writeKv(ws, target, key, value) {
  return target.explicit
    ? kvSetJsonAtRoot(target.root, key, value)
    : kvSetJsonInWorkspace(ws, key, value);
}

/**
 * Wake the repo's dispatch loop after a confirmed kv write. Both keys feed the
 * launch decision (runner, account) and nothing else ticks on a settings
 * change, so a row the old values gated would otherwise wait for an unrelated
 * event (UI-lu1b). Fire-and-forget: the write already succeeded, and a tick
 * failure must not turn the reply into an error.
 *
 * @param {string} root
 */
function kickScheduler(root) {
  Promise.resolve(tickWorkerQueue(root)).catch((err) => {
    log('worker tick after kv write failed for %s: %o', root, err);
  });
}

/**
 * Read the kv layer and normalize it for one reply. Writes always require
 * independent reads before and after the change.
 *
 * @param {WebSocket} ws
 * @param {{ root: string, explicit: boolean }} target
 * @param {boolean} [panel]
 * @returns {Promise<{ ok: true, found: boolean|undefined, warning: string|undefined, values: Record<string, string|boolean>, warnings: string[], raw: Record<string, unknown>|undefined }|{ ok: false, error: string }>}
 */
async function readSessionDefaults(ws, target, panel = false) {
  const read = await readKv(ws, target, SESSION_DEFAULTS_KV_KEY, panel);
  if (!read.ok) {
    return { ok: false, error: read.error || 'bd kv get failed' };
  }
  const normalized = normalizeSessionDefaults(read.value);
  const warnings = read.warning
    ? [read.warning, ...normalized.warnings]
    : normalized.warnings;
  return {
    ok: true,
    found: read.found,
    warning: read.warning,
    values: normalized.values,
    warnings,
    raw: read.value
  };
}

/** @param {string} code */
function workerUnavailable(code) {
  return {
    status: 'unavailable',
    effective_url: null,
    source: null,
    error: { code }
  };
}

/**
 * The readback for a missing queue-setting response contains only editable
 * settings. A partial queue must never replace a subscription snapshot.
 *
 * @param {string} root
 */
function queueSettings(root) {
  const queue = getWorkerRuntime().queueStore.snapshot(root);
  const fields = /** @type {const} */ ([
    'revision',
    'slots',
    'serial_lane_count',
    'provider_limit_policy',
    'repo_ops_auto_resolve',
    'repo_ops_opt_out',
    'orchestration_runtime',
    'quick_fix_orchestration_runtime',
    'orchestration_model',
    'orchestration_effort',
    'orchestration_speed',
    'quick_fix_orchestration_model',
    'quick_fix_orchestration_effort',
    'quick_fix_orchestration_speed',
    'applied_exec_preset',
    'applied_quick_fix_preset'
  ]);
  return {
    ...Object.fromEntries(fields.map((key) => [key, queue[key]])),
    ...specAuthoringSwitch(queue)
  };
}

/**
 * @param {string} root
 */
async function resolveSnapshot(root) {
  const finish = startPhase('address');
  const result = await resolveWorkerUrl({ root });
  finish(result.status === 'ok' ? 'ok' : 'error');
  return result.status === 'ok'
    ? result
    : workerUnavailable('helper_unavailable');
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleGetSessionDefaults(ws, req) {
  log('get-session-defaults');
  const target = kvTargetOf(ws, req.payload);
  if (!target.ok) {
    sendReply(
      ws,
      makeError(
        req,
        'bad_request',
        'payload.root_dir must be an absolute path in the available workspace list'
      )
    );
    return;
  }
  const versioned = /** @type {any} */ (req.payload)?.with_revision === true;
  const pending = pendingSettingsWrite(target.root, SESSION_DEFAULTS_KV_KEY);
  if (versioned && pending) {
    await pending.catch(() => {});
  }
  const read = await readSessionDefaults(ws, target, true);
  if (!read.ok) {
    sendReply(ws, makeError(req, 'kv_read_failed', read.error));
    return;
  }
  sendReply(
    ws,
    makeOk(req, {
      ...(versioned
        ? {
            root_dir: target.root,
            revision: settingsRevision(
              target.root,
              SESSION_DEFAULTS_KV_KEY,
              read
            )
          }
        : {}),
      ...(versioned && /** @type {any} */ (req.payload).with_queue === true
        ? { queue_settings: queueSettings(target.root) }
        : {}),
      values: read.values,
      warnings: read.warnings,
      worker_url: await resolveSnapshot(target.root)
    })
  );
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleSetSessionDefaults(ws, req) {
  log('set-session-defaults');
  const target = kvTargetOf(ws, req.payload);
  if (!target.ok) {
    sendReply(
      ws,
      makeError(
        req,
        'bad_request',
        'payload.root_dir must be an absolute path in the available workspace list'
      )
    );
    return;
  }
  await writeSettings(target.root, SESSION_DEFAULTS_KV_KEY, () =>
    saveSessionDefaults(ws, req, target)
  );
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {{ root: string, explicit: boolean }} target
 */
async function saveSessionDefaults(ws, req, target) {
  const { values, expected_revision: expected } = /** @type {any} */ (
    req.payload || {}
  );
  const supports_auto =
    /** @type {any} */ (req.payload)?.assignment_version === 1;
  if (
    !supports_auto &&
    [values?.quick_fix_impl_runtime, values?.quick_fix_impl_model].includes(
      'auto'
    )
  ) {
    sendReply(
      ws,
      makeError(
        req,
        'bad_request',
        '새 빠른 수정 규격을 사용하려면 새로고침하세요.'
      )
    );
    return;
  }
  const validated = validateSessionDefaultsPatch(values);
  if (!validated.ok) {
    sendReply(ws, makeError(req, 'bad_request', validated.reason));
    return;
  }

  const before = await readSessionDefaults(ws, target);
  if (!before.ok) {
    sendReply(ws, makeError(req, 'kv_read_failed', before.error));
    return;
  }
  if (
    expected !== undefined &&
    expected !== settingsRevision(target.root, SESSION_DEFAULTS_KV_KEY, before)
  ) {
    sendReply(
      ws,
      makeError(
        req,
        'revision_conflict',
        '다른 창에서 실행 기본값이 변경되었습니다'
      )
    );
    return;
  }
  // The stored runtime decides whether a split agy id fills in a runtime the
  // patch omitted, so the accepted patch is split again against it.
  const against_stored = validateSessionDefaultsPatch(values, {
    current: before.raw
  });
  if (!against_stored.ok) {
    sendReply(ws, makeError(req, 'bad_request', against_stored.reason));
    return;
  }
  if (
    !supports_auto &&
    ['quick_fix_impl_model', 'quick_fix_impl_runtime'].some(
      (key) =>
        Object.hasOwn(values, key) &&
        (values[key] === 'auto' || before.values[key] === 'auto')
    )
  ) {
    sendReply(
      ws,
      makeError(
        req,
        'bad_request',
        '새 설정이 있습니다. 새로고침 후 다시 저장하세요.'
      )
    );
    return;
  }
  const next = mergeSessionDefaults(before.raw, against_stored.patch);
  if (
    supports_auto &&
    values.quick_fix_impl_model === 'auto' &&
    !Object.hasOwn(values, 'quick_fix_impl_dispatch') &&
    !before.values.quick_fix_impl_dispatch &&
    before.values.quick_fix_impl_model &&
    before.values.quick_fix_impl_model !== 'auto'
  ) {
    next.quick_fix_impl_dispatch = 'delegated';
  }
  const planned = normalizeSessionDefaults(next);
  if (supports_auto) {
    for (const prefix of ['', 'quick_fix_']) {
      if (
        !Object.keys(values).some((key) => key.startsWith(prefix + 'impl_'))
      ) {
        continue;
      }
      const lane = prefix ? quickFixLaneValues(planned.values) : planned.values;
      const check = validateImplSettings(lane, { active_writer: false });
      if (!check.ok && lane.impl_dispatch !== 'main') {
        sendReply(ws, makeError(req, 'bad_request', check.reason));
        return;
      }
    }
  }
  const general_speed = validateExecSpeeds(planned.values);
  const quick_fix_speed = validateExecSpeeds(
    quickFixLaneValues(planned.values)
  );
  if (!general_speed.ok || !quick_fix_speed.ok) {
    // The quick_fix lane names its refusal by the storage key, so the two
    // lanes' rows stay distinguishable.
    const reason = !general_speed.ok
      ? /** @type {{ reason: string }} */ (general_speed).reason
      : `quick_fix_${/** @type {{ reason: string }} */ (quick_fix_speed).reason}`;
    sendReply(ws, makeError(req, 'bad_request', reason));
    return;
  }
  /** @type {{ before: number, after: number }|undefined} */
  let preset_clear;
  try {
    const runtime = getWorkerRuntime();
    for (let attempt = 0; attempt < 2; attempt++) {
      const queue = /** @type {Record<string, any>} */ (
        /** @type {unknown} */ (runtime.queueStore.snapshot(target.root))
      );
      // One patch may touch both profiles' kv keys, so each record is judged
      // on its OWN key set and only the falsified ones are released (design
      // §4.1). Both released records go in the same queue revision.
      const applies_to = APPLIES_TO_VALUES.filter((profile) =>
        runtime.execPresetCoordinator.changesAppliedExecPreset(
          queue[APPLIED_PRESET_FIELDS[profile]],
          before.values,
          planned.values,
          profile
        )
      );
      if (applies_to.length === 0) {
        break;
      }
      const cleared = runtime.queueStore.clearAppliedExecPreset(target.root, {
        expected_revision: queue.revision,
        applies_to
      });
      if (cleared.ok) {
        // Capture only this successful CAS. Other queue writes can land during kv I/O.
        preset_clear = {
          before: queue.revision,
          after: cleared.queue.revision
        };
        break;
      }
      if (!cleared.conflict || attempt === 1) {
        sendReply(
          ws,
          makeError(
            req,
            'queue_write_failed',
            'Failed to clear preset identity'
          )
        );
        return;
      }
    }
  } catch (err) {
    log(
      'session defaults preset identity clear failed for %s: %o',
      target.root,
      err
    );
    sendReply(
      ws,
      makeError(req, 'queue_write_failed', 'Failed to clear preset identity')
    );
    return;
  }

  const written = await writeKv(ws, target, SESSION_DEFAULTS_KV_KEY, next);
  if (!written.ok) {
    sendReply(
      ws,
      makeError(req, 'kv_write_failed', written.error || 'bd kv set failed')
    );
    return;
  }

  const after = await readSessionDefaults(ws, target);
  if (!after.ok) {
    sendReply(
      ws,
      makeError(
        req,
        'bd_readback_failed',
        after.error,
        readbackFailureDetail('kv_readback_failed')
      )
    );
    return;
  }
  for (const [key, value] of Object.entries(validated.patch)) {
    const observed = Object.hasOwn(after.values, key)
      ? after.values[key]
      : null;
    if (observed !== value) {
      sendReply(
        ws,
        makeError(
          req,
          'bd_readback_failed',
          `session default did not persist: ${key}`,
          readbackFailureDetail('kv_readback_mismatch')
        )
      );
      return;
    }
  }
  // The monitor's per-repo cache now holds a value this write replaced, and it
  // is the writer that knows which repo moved (UI-eey2 §9.4).
  invalidateSessionDefaults(target.root);
  if (Object.hasOwn(validated.patch, 'followup_auto_placement')) {
    recordFollowupPlacement(
      target.root,
      after.values.followup_auto_placement !== false
    );
  }
  kickScheduler(target.root);
  sendReply(
    ws,
    makeOk(req, {
      ...(expected !== undefined || preset_clear
        ? { root_dir: target.root }
        : {}),
      ...(preset_clear ? { preset_clear } : {}),
      ...(expected !== undefined
        ? {
            revision: settingsRevision(
              target.root,
              SESSION_DEFAULTS_KV_KEY,
              after
            )
          }
        : {}),
      values: after.values,
      warnings: after.warnings,
      worker_url: await resolveSnapshot(target.root)
    })
  );
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleSetWorkerUrlCommon(ws, req) {
  log('set-worker-url-common');
  const target = kvTargetOf(ws, req.payload);
  if (!target.ok) {
    sendBadRoot(ws, req);
    return;
  }
  const { value, expected_revision } = /** @type {any} */ (req.payload || {});
  if (
    (value !== null &&
      (typeof value !== 'string' || !isHttpOriginValue(value))) ||
    typeof expected_revision !== 'string' ||
    expected_revision.length === 0
  ) {
    sendReply(
      ws,
      makeError(
        req,
        'bad_request',
        'A canonical origin or null and a non-empty revision are required'
      )
    );
    return;
  }
  const saved = await commonSet({ value, expected_revision });
  if (saved.status !== 'ok') {
    const code = saved.error.code;
    sendReply(
      ws,
      makeError(req, code, `Common Worker address save failed: ${code}`)
    );
    return;
  }
  sendReply(
    ws,
    makeOk(req, {
      common_saved: true,
      common: saved.common,
      worker_url: await resolveSnapshot(target.root)
    })
  );
}

/**
 * The `payload.root_dir` refusal both account handlers share.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
function sendBadRoot(ws, req) {
  sendReply(
    ws,
    makeError(
      req,
      'bad_request',
      'payload.root_dir must be an absolute path in the available workspace list'
    )
  );
}

/**
 * Read the workspace account layer for one reply.
 *
 * Only a bd FAILURE is an error here. A corrupt or unsupported stored value is
 * a successful read of an `unusable` layer, and the settings pane must be able
 * to show that state to the one user who can fix it (§4).
 *
 * @param {WebSocket} ws
 * @param {{ root: string, explicit: boolean }} target
 * @param {boolean} [panel]
 * @returns {Promise<{ ok: true, state: 'absent'|'usable'|'unusable', values: Record<string, string>, warnings: string[], raw: Record<string, unknown>|undefined }|{ ok: false, error: string }>}
 */
async function readWorkspaceAccounts(ws, target, panel = false) {
  const read = await readKv(ws, target, WORKSPACE_ACCOUNTS_KV_KEY, panel);
  if (!read.ok) {
    return { ok: false, error: read.error || 'bd kv get failed' };
  }
  const normalized = normalizeWorkspaceAccounts(read);
  return {
    ok: true,
    state: normalized.state,
    values: normalized.values,
    warnings: normalized.warnings,
    raw: read.value
  };
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleGetWorkspaceAccounts(ws, req) {
  log('get-workspace-accounts');
  const target = kvTargetOf(ws, req.payload);
  if (!target.ok) {
    sendBadRoot(ws, req);
    return;
  }
  const versioned = /** @type {any} */ (req.payload)?.with_revision === true;
  const pending = pendingSettingsWrite(target.root, WORKSPACE_ACCOUNTS_KV_KEY);
  if (versioned && pending) {
    await pending.catch(() => {});
  }
  const read = await readWorkspaceAccounts(ws, target, true);
  if (!read.ok) {
    sendReply(ws, makeError(req, 'kv_read_failed', read.error));
    return;
  }
  sendReply(
    ws,
    makeOk(req, {
      ...(versioned
        ? {
            root_dir: target.root,
            revision: settingsRevision(
              target.root,
              WORKSPACE_ACCOUNTS_KV_KEY,
              read
            )
          }
        : {}),
      state: read.state,
      values: read.values,
      warnings: read.warnings
    })
  );
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleSetWorkspaceAccounts(ws, req) {
  log('set-workspace-accounts');
  const target = kvTargetOf(ws, req.payload);
  if (!target.ok) {
    sendBadRoot(ws, req);
    return;
  }
  await writeSettings(target.root, WORKSPACE_ACCOUNTS_KV_KEY, () =>
    saveWorkspaceAccounts(ws, req, target)
  );
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {{ root: string, explicit: boolean }} target
 */
async function saveWorkspaceAccounts(ws, req, target) {
  const { values, expected_revision: expected } = /** @type {any} */ (
    req.payload || {}
  );
  const invalid = validateWorkspaceAccountsPatch(values);
  if (invalid !== null) {
    sendReply(ws, makeError(req, 'bad_request', invalid));
    return;
  }
  /** @type {Record<string, string|null>} */
  const patch = {};
  for (const [key, value] of Object.entries(
    /** @type {Record<string, string|null>} */ (values)
  )) {
    patch[key] = value === null || value === '' ? null : value;
  }

  const before = await readWorkspaceAccounts(ws, target);
  if (!before.ok) {
    sendReply(ws, makeError(req, 'kv_read_failed', before.error));
    return;
  }
  if (
    expected !== undefined &&
    expected !==
      settingsRevision(target.root, WORKSPACE_ACCOUNTS_KV_KEY, before)
  ) {
    sendReply(
      ws,
      makeError(
        req,
        'revision_conflict',
        '다른 창에서 실행 계정이 변경되었습니다'
      )
    );
    return;
  }
  const next = mergeWorkspaceAccounts(before.raw, patch);

  const written = await writeKv(ws, target, WORKSPACE_ACCOUNTS_KV_KEY, next);
  if (!written.ok) {
    sendReply(
      ws,
      makeError(req, 'kv_write_failed', written.error || 'bd kv set failed')
    );
    return;
  }

  const after = await readWorkspaceAccounts(ws, target);
  if (!after.ok) {
    sendReply(
      ws,
      makeError(
        req,
        'bd_readback_failed',
        after.error,
        readbackFailureDetail('kv_readback_failed')
      )
    );
    return;
  }
  for (const [key, value] of Object.entries(patch)) {
    const observed = Object.hasOwn(after.values, key)
      ? after.values[key]
      : null;
    if (observed !== value) {
      sendReply(
        ws,
        makeError(
          req,
          'bd_readback_failed',
          `workspace account default did not persist: ${key}`,
          readbackFailureDetail('kv_readback_mismatch')
        )
      );
      return;
    }
  }
  // The monitor row projects this layer too (UI-e1ta §8): drop its cached
  // copy so the bulk window observes the account just written instead of the
  // one the TTL still holds. `workflow_session_defaults` is untouched here.
  invalidateWorkspaceAccounts(target.root);
  kickScheduler(target.root);
  sendReply(
    ws,
    makeOk(req, {
      ...(expected !== undefined
        ? {
            root_dir: target.root,
            revision: settingsRevision(
              target.root,
              WORKSPACE_ACCOUNTS_KV_KEY,
              after
            )
          }
        : {}),
      state: after.state,
      values: after.values,
      warnings: after.warnings
    })
  );
}
