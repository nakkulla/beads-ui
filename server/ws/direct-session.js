import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

/** @typedef {import('./worker-handlers.session-finish.js').SessionFinishDeps['runHub']} RunHub */
/** @typedef {{continue:string[],finish:string[]}} DirectSupport */
/**
 * `legacy` sends a Claude finish through `send`, as the hub contract asks when
 * `direct` is absent, incomplete, or carries another finish text.
 *
 * @typedef {{support:DirectSupport, legacy:boolean}} Capabilities
 */
/** @typedef {{request_id:string, root_dir:string, bead_id:string, agent:string, session_id:string, cwd:string}} Identity */
const AGENTS = ['claude', 'codex', 'agy'];
const READ_TIMEOUT = 15000;
const CACHE_MS = 60000;

const CHECK_REFUSALS = new Set([
  'evidence_invalid',
  'approval_invalid',
  'workspace_changed',
  'worker_owned',
  'bad_request',
  'conflict'
]);

/**
 * Keep the registration key on every hub call. A transport failure may have
 * followed a successful submit, so it cannot be treated as a refusal.
 *
 * @param {RunHub} runHub
 * @param {string} operation
 * @param {string} root_dir
 * @param {{bead_id:string,round:number,request_id:string}} row
 * @param {Record<string,any>} [extra]
 */
export async function callPrerequisiteHub(
  runHub,
  operation,
  root_dir,
  row,
  extra = {}
) {
  const { bead_id, round, request_id } = row;
  const payload = {
    version: 1,
    root_dir,
    bead_id,
    round,
    request_id,
    ...extra
  };
  try {
    const reply = await runHub(['direct-prerequisite', operation], {
      input: JSON.stringify(payload),
      timeout_ms: operation === 'resume' ? 90000 : 20000
    });
    if (reply.code === 124 || reply.code === 127 || reply.timed_out) {
      return null;
    }
    const body = parseHubJson(reply.stdout);
    // A check refusal can be a bare HubError without an operation envelope.
    if (
      operation === 'check' &&
      body &&
      (body.ok === false || body.outcome === 'refused') &&
      (body.operation === undefined || body.operation === operation) &&
      (body.version === undefined || body.version === 1) &&
      CHECK_REFUSALS.has(body.code)
    ) {
      return { outcome: 'refused', code: body.code };
    }
    if (!body || body.operation !== operation || body.version !== 1) {
      return null;
    }
    if (operation === 'check') {
      return reply.code === 0 &&
        body.ok === true &&
        body.outcome === 'completed'
        ? body
        : null;
    }
    if (
      body.root_dir !== root_dir ||
      body.bead_id !== bead_id ||
      body.round !== round ||
      body.request_id !== payload.request_id
    ) {
      return null;
    }
    if (
      body.outcome === 'completed' &&
      (reply.code !== 0 || body.ok !== true)
    ) {
      return null;
    }
    return body;
  } catch {
    return null;
  }
}

/** @param {unknown} id */
export function validRequestId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(id);
}

/**
 * @param {string} stdout
 * @returns {Record<string,any>|null}
 */
export function parseHubJson(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {RunHub} runHub
 * @param {string[]} args
 */
async function readHub(runHub, args) {
  try {
    const result = await runHub(args, { timeout_ms: READ_TIMEOUT });
    const body = parseHubJson(result.stdout);
    return result.code === 0 && body?.ok === true ? body : null;
  } catch {
    return null;
  }
}

/**
 * @param {RunHub} runHub
 * @param {string} block
 * @returns {Promise<Capabilities|null>}
 */
async function probe(runHub, block) {
  const body = await readHub(runHub, ['capabilities']);
  if (!body || !Array.isArray(body.operations)) {
    return null;
  }
  const old_finish = body.operations.includes('send') ? ['claude'] : [];
  const direct = body.direct_session;
  if (
    !body.operations.includes('direct') ||
    !direct ||
    direct.version !== 1 ||
    !Array.isArray(direct.operations) ||
    !Array.isArray(direct.agents) ||
    !direct.operations.includes('status')
  ) {
    return { legacy: true, support: { continue: [], finish: old_finish } };
  }
  const agents = AGENTS.filter((agent) => direct.agents.includes(agent));
  const legacy =
    !direct.operations.includes('finish') ||
    direct.finish_text_sha256 !==
      createHash('sha256').update(block).digest('hex');
  return {
    legacy,
    support: {
      continue: direct.operations.includes('continue') ? agents : [],
      finish: legacy ? old_finish : agents
    }
  };
}

/**
 * One capability read for concurrent screens and clicks. Queue builders only
 * read the last result. A failed probe never enables a legacy send. The server
 * process turns the reads for screens on with `start`, so code that merely
 * draws a queue never runs the hub.
 *
 * @param {RunHub} runHub
 * @param {string} block
 */
export function directCapabilities(runHub, block) {
  /** @type {Capabilities|null} */
  let current = null;
  /** @type {Promise<Capabilities|null>|null} */
  let pending = null;
  let expires = 0;
  let started = false;
  async function read() {
    if (Date.now() < expires) {
      return current;
    }
    pending ??= probe(runHub, block).then((value) => {
      if (!isDeepStrictEqual(value, current)) {
        current = value;
      }
      expires = Date.now() + (value ? CACHE_MS : 5000);
      pending = null;
      return current;
    });
    return pending;
  }
  return {
    peek: () => current?.support ?? null,
    read,
    start() {
      started = true;
      return read();
    },
    /** @param {() => void} changed - Called only when the hub answers something else. */
    async refresh(changed) {
      if (!started) {
        return;
      }
      const before = current;
      await read();
      if (current !== before) {
        changed();
      }
    }
  };
}

/**
 * Inspect reports the current pane, state supplies cwd. A closed pane can
 * have no terminal in inspect. Only the hub knows the last registration.
 *
 * @param {RunHub} runHub
 * @param {string} agent
 * @param {string} session_id
 */
export async function inspectDirectTarget(runHub, agent, session_id) {
  const body = await readHub(runHub, ['inspect', session_id]);
  if (!body || body.agent !== agent || body.session_id !== session_id) {
    return undefined;
  }
  const { terminal, generation, pane_id } = body;
  if (!terminal) {
    return !pane_id && ['dead', 'unknown'].includes(body.alive)
      ? null
      : undefined;
  }
  if (
    typeof terminal !== 'string' ||
    (generation != null && !Number.isSafeInteger(generation)) ||
    (pane_id != null && typeof pane_id !== 'string')
  ) {
    return undefined;
  }
  return {
    terminal,
    generation: generation ?? null,
    ...(pane_id ? { pane_id } : {})
  };
}

/**
 * A nonzero exit may carry a confirmed refusal. Preflight errors have no
 * ledger row. An unreadable response never justifies a second execution.
 *
 * @param {RunHub} runHub
 * @param {string} operation
 * @param {Record<string, unknown>} payload
 * @returns {Promise<Record<string,any>|null>}
 */
async function callDirect(runHub, operation, payload) {
  try {
    const result = await runHub(['direct', operation], {
      input: JSON.stringify({ version: 1, ...payload }),
      timeout_ms: operation === 'status' ? READ_TIMEOUT : 60000
    });
    if (result.code === 124 || result.timed_out) {
      return null;
    }
    const body = parseHubJson(result.stdout);
    if (body?.outcome === 'completed') {
      const valid =
        ['existing', 'restored'].includes(body.window?.state) &&
        (body.operation === 'continue'
          ? body.window.selected === true
          : ['sent', 'queued'].includes(body.delivery?.state));
      return valid ? body : null;
    }
    if (body && ['in_progress', 'refused', 'unknown'].includes(body.outcome)) {
      return body;
    }
    if (
      operation !== 'status' &&
      body?.ok === false &&
      typeof body.code === 'string'
    ) {
      return { outcome: 'refused', code: body.code };
    }
  } catch {
    // A transport error can occur after the hub has recorded the effect.
  }
  return null;
}

/**
 * @param {RunHub} runHub
 * @param {'finish'|'continue'} operation
 * @param {Identity} identity
 * @param {Record<string,unknown>|null} target
 */
export async function runDirect(runHub, operation, identity, target) {
  const result = await callDirect(runHub, operation, { ...identity, target });
  const pending_request =
    ['reconcile_request', 'session_starting'].includes(result?.code) &&
    validRequestId(result?.pending_request)
      ? result?.pending_request
      : null;
  let body = result;
  // The hub replays an unfinished request as it was stored, so only `status`
  // can tell that its startup screen or interrupted send has ended since.
  if (
    pending_request ||
    !result ||
    ['in_progress', 'unknown'].includes(result.outcome)
  ) {
    const status = await callDirect(runHub, 'status', {
      ...identity,
      request_id: pending_request || identity.request_id
    });
    // A different issue or operation can hold this session. Its delivery
    // must never mark the current Bead as sent.
    if (
      status &&
      status.operation === operation &&
      (!pending_request || status.bead_id === identity.bead_id) &&
      status.code !== 'request_missing'
    ) {
      body = status;
    }
  }
  const window = body?.window?.state ?? result?.window?.state ?? 'none';
  const selected = body?.window?.selected === true;
  const state = body?.outcome === 'completed' ? body.delivery?.state : null;
  const delivery =
    state === 'queued'
      ? 'queued'
      : state === 'sent' && window === 'restored'
        ? 'resumed'
        : state === 'sent' && window === 'existing'
          ? 'typed'
          : null;
  const outcome = body?.outcome ?? 'unknown';
  return {
    outcome,
    reason: body?.code ?? (outcome === 'unknown' ? 'not_confirmed' : null),
    window,
    selected,
    pending_request,
    delivery
  };
}
