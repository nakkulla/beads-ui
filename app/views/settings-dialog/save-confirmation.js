import { isReadRequest } from '../../data/channel-recovery.js';
import { canonicalJson } from '../../data/keyed-patch.js';

/**
 * @typedef {(type: any, payload: Record<string, any>) => Promise<any>} Send
 * @typedef {{root_dir: string, revision: string}} SettingsRevision
 */

/** @param {unknown} error */
export function lostReply(error) {
  const reason = /** @type {any} */ (error);
  if (reason?.code) {
    return reason.code === 'bd_readback_failed' || reason.code === 'timeout';
  }
  return /ws disconnected|time(?:d out|out)/i.test(reason?.message || '');
}

/**
 * A reply for a different repository can never establish a write baseline.
 *
 * @param {any} res
 * @param {string|null} root
 * @returns {SettingsRevision|null}
 */
export function confirmedRevision(res, root) {
  if (
    !res ||
    typeof res.root_dir !== 'string' ||
    !res.root_dir ||
    (root && res.root_dir !== root) ||
    typeof res.revision !== 'string' ||
    !res.revision
  ) {
    return null;
  }
  return { root_dir: res.root_dir, revision: res.revision };
}

/**
 * Only an acknowledged conflict is a refusal. After transport loss, observe
 * the exact key set (null means deletion), without repeating the mutation.
 *
 * @param {Send} send
 * @param {string} type
 * @param {Record<string, any>} payload
 */
export async function saveValues(send, type, payload) {
  const { root_dir, expected_revision, values } = payload;
  if (!expected_revision) {
    return send(type, payload);
  }
  const read = () =>
    send(
      type === 'set-workspace-accounts'
        ? 'get-workspace-accounts'
        : 'get-session-defaults',
      { root_dir }
    );
  try {
    const response = await send(type, payload);
    if (confirmedRevision(response, root_dir) && response.values) {
      return response;
    }
  } catch (err) {
    const conflict = /** @type {any} */ (err)?.code === 'revision_conflict';
    if (!conflict && !lostReply(err)) {
      throw err;
    }
    if (conflict) {
      const current = await read().catch(() => null);
      throw Object.assign(
        new Error('다른 창에서 변경되었습니다. 최신값을 확인하세요'),
        {
          code: 'revision_conflict',
          current: confirmedRevision(current, root_dir) ? current : null
        }
      );
    }
  }
  const current = await read().catch(() => null);
  if (
    confirmedRevision(current, root_dir) &&
    current.values &&
    current.state !== 'unusable' &&
    Object.entries(values).every(
      ([key, value]) => (current.values[key] ?? null) === value
    )
  ) {
    return { ...current, verified: true };
  }
  throw Object.assign(
    new Error('저장 결과 미확인 · 최신값을 다시 확인하세요'),
    { code: 'unconfirmed' }
  );
}

/** @param {any} queue */
export function hasRevision(queue) {
  return Number.isSafeInteger(queue?.revision) && queue.revision >= 0;
}

/**
 * Compare only what the control actually wrote. The server may have changed
 * unrelated fields in a later revision.
 *
 * @param {string} type
 * @param {any} request
 * @param {any} observed
 */
function matchesQueue(type, request, observed) {
  if (!hasRevision(observed) || observed.revision < request.expected_revision) {
    return false;
  }
  if (type === 'worker-queue-set-slots') {
    return observed.slots === request.slots;
  }
  if (type === 'worker-queue-set-serial-lane-count') {
    return observed.serial_lane_count === request.count;
  }
  if (type === 'worker-repo-ops-opt-out-toggle') {
    return observed.repo_ops_opt_out?.[request.kind] === request.opted_out;
  }
  const policy = type === 'worker-provider-limit-policy-set';
  const values = policy ? request.patch : request.values;
  const source = policy
    ? observed.provider_limit_policy?.[request.runner]
    : observed;
  return (
    values &&
    source &&
    Object.entries(values).every(
      ([key, value]) => canonicalJson(source[key]) === canonicalJson(value)
    )
  );
}

/**
 * Queue switches that show what a re-read found instead of judging whether
 * the lost write landed.
 */
const READ_BACK_SWITCHES = [
  'worker-queue-set-repo-ops-auto-resolve',
  'worker-queue-set-spec-authoring-auto-open'
];

/**
 * One boundary for the settings dialog. The server still accepts legacy
 * unversioned clients. This client only edits a version it actually read.
 *
 * @param {{ send: Send, connectedRoot: () => string|undefined, initialWorkspace?: Promise<unknown>, queueFor: (root: string) => any, refresh: (type: string) => Promise<any> }} options
 * @returns {(type: string, payload?: unknown) => Promise<any>}
 */
export function createSettingsTransport(options) {
  /** @type {Set<string>} */
  const in_flight = new Set();
  const missing = '저장소와 현재 설정을 확인한 뒤 변경할 수 있습니다';
  /**
   * @param {string} type
   * @param {string} root_dir
   * @param {boolean} [with_queue]
   */
  async function read(type, root_dir, with_queue = false) {
    if (!root_dir) {
      throw new Error(missing);
    }
    const result = await options.send(type, {
      root_dir,
      with_revision: true,
      ...(with_queue ? { with_queue } : {})
    });
    if (
      !confirmedRevision(result, root_dir) ||
      !result.values ||
      (type === 'get-session-defaults' && !result.worker_url)
    ) {
      throw new Error(missing);
    }
    return result;
  }
  return async (type, payload) => {
    const request = /** @type {Record<string, any>} */ (payload || {});
    if (type === 'get-session-defaults' || type === 'get-workspace-accounts') {
      if (
        !request.root_dir &&
        !options.connectedRoot() &&
        options.initialWorkspace
      ) {
        await options.initialWorkspace;
      }
      return read(type, request.root_dir ?? options.connectedRoot());
    }
    const root_dir = request.root_dir ?? options.connectedRoot();
    const manual_run =
      type === 'worker-repo-operation-deploy-run' ||
      type === 'worker-repo-operation-verify-run';
    if (manual_run && (!root_dir || !hasRevision(options.queueFor(root_dir)))) {
      return { ok: false, reason: missing };
    }
    if (isReadRequest(type) || manual_run) {
      return options.send(type, request);
    }
    const layer =
      type === 'set-session-defaults' || type === 'set-workspace-accounts';
    const preset = type === 'apply-impl-preset-global';
    const queue = type.startsWith('worker-') || preset;
    const address = type === 'set-worker-url-common';
    const revision = request.expected_revision;
    if (type === 'display-policy-set' && !options.connectedRoot()) {
      throw new Error(missing);
    }
    if (layer || address) {
      if (!root_dir || typeof revision !== 'string' || !revision) {
        throw new Error(missing);
      }
    } else if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new Error(missing);
    }
    if (queue && (!root_dir || !hasRevision(options.queueFor(root_dir)))) {
      throw new Error(missing);
    }
    if (
      preset &&
      (!request.expected_session_revision ||
        !Number.isSafeInteger(request.expected_queue_revision))
    ) {
      throw new Error(missing);
    }
    const body = layer || queue || address ? { ...request, root_dir } : request;
    const key = JSON.stringify([type, body]);
    if (in_flight.has(key)) {
      throw new Error('이미 저장 중입니다');
    }
    in_flight.add(key);
    try {
      return await options.send(type, body);
    } catch (err) {
      if (layer || address || !lostReply(err)) {
        throw err;
      }
      if (queue) {
        const current = await read(
          'get-session-defaults',
          root_dir,
          true
        ).catch(() => null);
        const settings = current?.queue_settings;
        if (READ_BACK_SWITCHES.includes(type) && settings) {
          return { queue_settings: settings };
        }
        if (!preset && matchesQueue(type, request, settings)) {
          return { applied: true, verified: true };
        }
        if (
          preset &&
          settings?.revision > request.expected_queue_revision &&
          [
            settings.applied_exec_preset,
            settings.applied_quick_fix_preset
          ].some(
            (record) =>
              record?.id === request.preset_id && record.revision === revision
          )
        ) {
          return {
            applied: true,
            verified: true,
            queue_applied: true,
            values: current.values,
            warnings: current.warnings,
            root_dir,
            session_revision: current.revision
          };
        }
      } else {
        const reply = await options.refresh(type).catch(() => null);
        if (reply?.snapshot) {
          return {
            ...reply,
            ok: false,
            code: 'unconfirmed',
            message: '저장 결과 미확인 · 최신값을 확인하세요'
          };
        }
      }
      throw Object.assign(new Error('저장 결과 미확인 · 최신값을 확인하세요'), {
        code: 'unconfirmed'
      });
    } finally {
      in_flight.delete(key);
    }
  };
}
