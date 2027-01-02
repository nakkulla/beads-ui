import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runShell } from '../bd.js';
import { beadDeferLockKey } from '../worker/bead-defer.js';
import { activeDirectWait } from '../worker/queue-store.js';
import { hasExternalWaitKey } from '../worker/runnable-cache.js';
import {
  isSafeSessionId,
  parseSessionRef,
  resolveSessionFile
} from '../worker/session-ref.js';
import {
  directCapabilities,
  inspectDirectTarget,
  parseHubJson,
  runDirect,
  validRequestId
} from './direct-session.js';
import { sessionExcludedBeadIds } from './lane-membership.js';

/**
 * Copy of the dotfiles `## 직접 세션 마무리` block, with the ADR approval
 * instructions removed ahead of dotfiles-2phhc. Fill only the `<Bead ID>` slot.
 *
 * @type {string}
 */
export const SESSION_FINISH_BLOCK = [
  '[beads-ui 마무리] 사용자가 beads-ui의 직접 세션 타일에서 이 Bead의 [마무리]를 눌렀다.',
  '- 대상 Bead: <Bead ID>',
  '',
  '뜻: 사용자는 이 Bead의 작업이 끝났다고 판단했고, 이 세션이 남은 마감 절차를 끝내기를 바란다.',
  '1. 대상 Bead를 `bd show --json`으로 다시 읽는다. 이 세션이 잡은 Bead가 아니거나 이미 `in_progress`가 아니면 그 사실을 한 줄로 말하고 끝낸다.',
  '2. 닫기 전에 사용자의 완료 확인만 기다리고 있었다면 이 입력이 그 확인이다. 세션이 스스로 확인할 수 있는 결과(PR 머지 여부, 잡 결과, 파일·커밋 존재 등)는 이 입력으로 대신하지 않고 확인하며, 증거가 없으면 그 사실만 한 줄로 묻고 턴을 끝낸다.',
  '3. 이 Bead의 route가 정한 Finish 절차를 남은 데부터 끝까지 진행한다. PR로 전달하는 route는 PR 전달까지다.',
  '4. 대상 Bead 하나만 마감한다. 이 세션이 잡은 다른 Bead는 건드리지 않는다.',
  '',
  '[마무리] 클릭이 대신하는 사용자 답은 완료 확인에 한정된다. `impl_entry`·`plan_approval`·리뷰어 선택·머지·폐기의 근거는 각각의 절차에서 확인한다. 사용자 답이 필요하거나 하드 스톱에 걸리면 필요한 것을 한 줄로 묻고 턴을 끝낸다.'
].join('\n');

/** Time the hub gets to read one session state. */
const HUB_STATE_TIMEOUT_MS = 15000;
/** Resume waits 20 s for the window and 3 s for the delivery check. */
const HUB_SEND_TIMEOUT_MS = 60000;

/**
 * @typedef {Object} SessionFinishReply
 * @property {string} bead_id
 * @property {boolean} sent
 * @property {'resumed'|'typed'|'queued'|null} delivery
 * @property {string|null} reason
 */

/**
 * @typedef {Object} SessionFinishBead
 * @property {string} [status]
 * @property {string[]} [labels]
 * @property {string} [title]
 * @property {Record<string, unknown>} [metadata]
 */

/**
 * @typedef {Object} SessionFinishDeps
 * @property {(root_dir: string, bead_id: string) => Promise<SessionFinishBead|null>} readBead - Fresh Bead read, never a screen cache.
 * @property {(root_dir: string) => Record<string, any>} snapshot - Decorated queue snapshot, the one the tile was drawn from.
 * @property {(root_dir: string, bead_id: string) => { attempts: any[], interactive_sessions: Record<string, any> }} ownership - Untrimmed Worker attempts (queue and transferred records of this Bead) and conversation records; throws when the queue cannot be read.
 * @property {(args: string[], options: { input?: string, timeout_ms: number }) => Promise<{ code: number, stdout: string, stderr: string, timed_out?: boolean }>} runHub
 * @property {(root_dir:string)=>Promise<string>} [repositoryRoot]
 * @property {(target: string) => string} realpath - Throws when the path cannot be resolved.
 * @property {typeof resolveSessionFile} [locate]
 * @property {Set<string>} [in_flight] - Process-wide issue and session reservations.
 */

/**
 * Fill the single `<Bead ID>` slot of the finish block.
 *
 * @param {string} bead_id
 * @returns {string}
 */
export function fillSessionFinishBlock(bead_id) {
  return SESSION_FINISH_BLOCK.replace('<Bead ID>', () => bead_id);
}

/**
 * @param {string} reason
 * @param {string} bead_id
 * @returns {SessionFinishReply}
 */
function refusal(bead_id, reason) {
  return { bead_id, sent: false, delivery: null, reason };
}

/**
 * @param {SessionFinishDeps} deps
 * @param {string} root
 * @param {string} bead_id
 * @param {string} session_id
 */
function workerOwnsSession(deps, root, bead_id, session_id) {
  const owned = deps.ownership(root, bead_id);
  return [...owned.attempts, ...Object.values(owned.interactive_sessions)].some(
    (row) => row?.session_id === session_id
  );
}

/**
 * Map one `session-hub send` result to the reply, whatever its exit code.
 *
 * @param {string} bead_id
 * @param {{ code: number, stdout: string }} result
 * @returns {SessionFinishReply}
 */
export function mapHubSend(bead_id, result) {
  if (result.code === 127 && result.stdout.trim().length === 0) {
    return refusal(bead_id, 'hub_unavailable');
  }
  const body = parseHubJson(result.stdout);
  if (body === null) {
    return refusal(bead_id, 'hub_invalid_response');
  }
  if (body.ok === true) {
    if (body.resumed === true) {
      if (body.transcript_confirmed === true) {
        return { bead_id, sent: true, delivery: 'resumed', reason: null };
      }
      return refusal(
        bead_id,
        body.trust_prompt === true ? 'trust_prompt' : 'resume_unconfirmed'
      );
    }
    return {
      bead_id,
      sent: true,
      delivery: body.queued === true ? 'queued' : 'typed',
      reason: null
    };
  }
  if (body.ok === false && typeof body.code === 'string' && body.code) {
    return refusal(bead_id, body.code);
  }
  return refusal(bead_id, 'hub_invalid_response');
}

/**
 * Whether `child` is the root or lies under it.
 *
 * @param {string} root
 * @param {string} child
 * @returns {boolean}
 */
function isInside(root, child) {
  return child === root || child.startsWith(root + path.sep);
}

/**
 * @param {SessionFinishDeps} deps
 * @param {string} root
 * @param {string} bead_id
 * @param {string} session_id
 * @param {import('../worker/queue-store.js').SessionHandoff} [record]
 * @param {string} [repository]
 */
export async function inspectHumanSession(
  deps,
  root,
  bead_id,
  session_id,
  record,
  repository
) {
  if (workerOwnsSession(deps, root, bead_id, session_id)) {
    return { reason: 'session_mismatch' };
  }
  const state = await deps.runHub(['state', session_id], {
    timeout_ms: HUB_STATE_TIMEOUT_MS
  });
  const body = parseHubJson(state.stdout);
  if (
    state.code !== 0 ||
    !body ||
    body.ok !== true ||
    typeof body.cwd !== 'string' ||
    !body.cwd
  ) {
    return { reason: 'session_unverified' };
  }
  const repo = repository ?? deps.realpath(root);
  try {
    if (!isInside(repo, deps.realpath(body.cwd))) {
      return { reason: 'session_mismatch' };
    }
  } catch (error) {
    // Only the same cwd verified before our own move/removal can disappear.
    if (
      /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT' ||
      record?.cwd !== body.cwd ||
      !['move', 'remove'].includes(record?.worktree_plan.action ?? '')
    ) {
      return { reason: 'session_mismatch' };
    }
  }
  return { body };
}

export const DIRECT_CAPABILITIES = directCapabilities(
  runSessionHub,
  SESSION_FINISH_BLOCK
);

/** @typedef {{root_dir:string,bead_id:string,request_id?:string,session?:{provider:string,session_id:string}}} DirectRequest */

/**
 * Both actions hold the issue before the Bead read and the session as soon
 * as the authoritative reference is known. Handoff uses the same keys.
 *
 * @param {SessionFinishDeps} deps
 * @param {'continue'|'finish'} operation
 */
function createDirectAction(deps, operation) {
  const in_flight = deps.in_flight ?? new Set();
  const capabilities =
    deps.runHub === runSessionHub
      ? DIRECT_CAPABILITIES
      : directCapabilities(deps.runHub, SESSION_FINISH_BLOCK);

  /** @param {DirectRequest} request */
  return async function act(request) {
    const { root_dir, bead_id, session } = request;
    const request_id =
      request.request_id === undefined && operation === 'finish'
        ? randomUUID()
        : request.request_id;
    const base = {
      bead_id,
      request_id,
      window: 'none',
      selected: false,
      pending_request: null
    };
    /** @param {string} reason */
    const refuse = (reason) => ({
      ...base,
      outcome: 'refused',
      reason,
      delivery: null
    });
    if (!request_id || !validRequestId(request_id)) {
      return refuse('invalid_request_id');
    }
    if (
      bead_id.length > 80 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]*-[A-Za-z0-9][A-Za-z0-9.]*$/.test(bead_id)
    ) {
      return refuse('invalid_bead_id');
    }
    const key = beadDeferLockKey(root_dir, bead_id);
    if (in_flight.has(key)) {
      return refuse('in_flight');
    }
    in_flight.add(key);
    /** @type {string|undefined} */
    let held;
    try {
      const bead = await deps.readBead(root_dir, bead_id);
      const queue = deps.snapshot(root_dir);
      if (queue.session_handoffs?.[bead_id]) {
        return refuse('handoff_pending');
      }
      const wait =
        operation === 'continue' && bead?.status === 'open'
          ? activeDirectWait(queue, bead_id)
          : undefined;
      if (
        !bead ||
        (!wait && bead.status !== 'in_progress') ||
        hasExternalWaitKey(bead) ||
        sessionExcludedBeadIds(queue, wait ? bead_id : undefined).has(bead_id)
      ) {
        return refuse('not_session_tile');
      }
      const entry = parseSessionRef(bead.metadata?.session_ref).at(-1);
      if (!entry) {
        return refuse('no_session_ref');
      }
      const { session_id, provider: agent } = entry;
      if (
        wait &&
        (wait.original_session_id !== session_id || wait.agent !== agent)
      ) {
        return refuse('session_changed');
      }
      if (
        (operation === 'continue' || session !== undefined) &&
        (session?.provider !== agent || session.session_id !== session_id)
      ) {
        return refuse('session_changed');
      }
      if (
        !isSafeSessionId(session_id) ||
        session_id.startsWith('-') ||
        ['.', '..'].includes(session_id)
      ) {
        return refuse('unsafe_session_id');
      }
      if (agent === 'hermes') {
        return refuse('provider_unsupported');
      }
      if (in_flight.has(session_id)) {
        return refuse('in_flight');
      }
      held = session_id;
      in_flight.add(held);
      const { locality } = (deps.locate ?? resolveSessionFile)(entry);
      if (locality === 'remote') {
        return refuse('not_local');
      }
      const supported = await capabilities.read();
      if (!supported) {
        return refuse('hub_unverified');
      }
      if (!supported.support[operation].includes(agent)) {
        return refuse('hub_unsupported');
      }
      const legacy = supported.legacy && operation === 'finish';
      if (legacy && locality !== 'local') {
        return refuse('not_local');
      }
      const root = deps.repositoryRoot
        ? await deps.repositoryRoot(root_dir)
        : deps.realpath(root_dir);
      const inspected = await inspectHumanSession(
        deps,
        root_dir,
        bead_id,
        session_id,
        undefined,
        root
      );
      const state = inspected.body;
      if (!state || state.agent !== agent || state.session_id !== session_id) {
        return refuse('session_mismatch');
      }
      const target = legacy
        ? null
        : await inspectDirectTarget(deps.runHub, agent, session_id);
      if (target === undefined) {
        return refuse('session_unverified');
      }
      // Capability and window reads may outlive a change of the current
      // conversation. Never redirect a click to the replacement.
      const latest = await deps.readBead(root_dir, bead_id);
      if (
        !latest ||
        latest.status !== (wait ? 'open' : 'in_progress') ||
        hasExternalWaitKey(latest)
      ) {
        return refuse('not_session_tile');
      }
      const current = parseSessionRef(latest.metadata?.session_ref).at(-1);
      if (
        current?.session_id !== session_id ||
        current.provider !== agent ||
        current.host !== entry.host
      ) {
        return refuse('session_changed');
      }
      const fresh = deps.snapshot(root_dir);
      if (
        fresh.session_handoffs?.[bead_id] ||
        (wait && activeDirectWait(fresh, bead_id)?.round !== wait.round) ||
        sessionExcludedBeadIds(fresh, wait ? bead_id : undefined).has(
          bead_id
        ) ||
        workerOwnsSession(deps, root_dir, bead_id, session_id)
      ) {
        return refuse('session_mismatch');
      }
      if (legacy) {
        const result = await deps
          .runHub(['send', session_id], {
            input: fillSessionFinishBlock(bead_id),
            timeout_ms: HUB_SEND_TIMEOUT_MS
          })
          .catch(() => ({ code: 124, stdout: '' }));
        const sent = mapHubSend(bead_id, result);
        const unknown = ['hub_invalid_response', 'resume_unconfirmed'].includes(
          sent.reason ?? ''
        );
        return {
          ...base,
          reason: sent.reason,
          delivery: sent.delivery,
          outcome: sent.sent ? 'completed' : unknown ? 'unknown' : 'refused',
          window:
            sent.delivery === 'resumed'
              ? 'restored'
              : sent.sent
                ? 'existing'
                : 'none'
        };
      }
      const result = await runDirect(
        deps.runHub,
        operation,
        {
          request_id,
          root_dir: root,
          cwd: deps.realpath(state.cwd),
          bead_id,
          agent,
          session_id
        },
        target
      );
      return { ...base, ...result };
    } catch {
      return refuse('session_mismatch');
    } finally {
      if (held) {
        in_flight.delete(held);
      }
      in_flight.delete(key);
    }
  };
}

/** @param {SessionFinishDeps} deps */
export function createSessionContinue(deps) {
  const act = createDirectAction(deps, 'continue');
  /** @param {DirectRequest} request */
  return async (request) => {
    const {
      bead_id,
      request_id,
      outcome,
      reason,
      window,
      selected,
      pending_request
    } = await act(request);
    return {
      bead_id,
      request_id,
      outcome,
      reason,
      window,
      selected,
      pending_request
    };
  };
}

/** @param {SessionFinishDeps} deps */
export function createSessionFinish(deps) {
  const act = createDirectAction(deps, 'finish');
  /** @param {DirectRequest} request */
  return async (request) => {
    const {
      bead_id,
      request_id,
      outcome,
      reason,
      window,
      delivery,
      pending_request
    } = await act(request);
    return {
      bead_id,
      request_id,
      outcome,
      reason,
      window,
      delivery,
      sent: delivery !== null,
      pending_request
    };
  };
}

/**
 * @typedef {Object} SessionFinishSent
 * @property {(root_dir: string, bead_id: string, at: string) => void} remember - Record one successful send; call only for `sent: true`.
 * @property {(root_dir: string, rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>} decorate - Add `finish_sent_at` to the `session_active` rows of one repository and forget every entry of it whose Bead is no longer an `in_progress` row.
 */

/**
 * Create the `[마무리]` send-time memory (UI-wjrm). It lives in server process
 * memory only, keyed by repository and Bead id: a restart forgets it, and
 * nothing is written to a Bead, the queue, or the disk.
 *
 * @returns {SessionFinishSent}
 */
export function createSessionFinishSent() {
  /** @type {Map<string, string>} */
  const sent_at = new Map();

  /**
   * @param {string} root_dir
   * @param {string} bead_id
   */
  function keyOf(root_dir, bead_id) {
    return `${root_dir}\u0000${bead_id}`;
  }

  return {
    remember(root_dir, bead_id, at) {
      sent_at.set(keyOf(root_dir, bead_id), at);
    },
    decorate(root_dir, rows) {
      /** @type {Set<string>} */
      const live = new Set();
      for (const row of rows) {
        if (row && row.status === 'in_progress') {
          live.add(String(row.bead_id));
        }
      }
      const prefix = keyOf(root_dir, '');
      for (const key of [...sent_at.keys()]) {
        if (key.startsWith(prefix) && !live.has(key.slice(prefix.length))) {
          sent_at.delete(key);
        }
      }
      return rows.map((row) => {
        const at = row ? sent_at.get(keyOf(root_dir, String(row.bead_id))) : '';
        return at ? { ...row, finish_sent_at: at } : row;
      });
    }
  };
}

/**
 * The process-wide send-time memory both the Worker and the Monitor
 * projections read, so the two tabs draw the same `마무리 중` tile.
 *
 * @type {SessionFinishSent}
 */
export const SESSION_FINISH_SENT = createSessionFinishSent();

/**
 * Default `session-hub` runner: the same binary path the launcher uses.
 *
 * @param {string[]} args
 * @param {{ input?: string, timeout_ms: number }} options
 */
export function runSessionHub(args, options) {
  return runShell(path.join(os.homedir(), 'bin', 'session-hub'), args, options);
}

/**
 * @param {string} target
 * @returns {string}
 */
export function realpathOf(target) {
  return fs.realpathSync(target);
}

/** @param {string} root */
export async function repositoryRoot(root) {
  const repo = realpathOf(root);
  if (
    !fs.statSync(path.join(repo, '.git'), { throwIfNoEntry: false })?.isFile()
  ) {
    return repo;
  }
  const common = await runShell(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: repo, timeout_ms: HUB_STATE_TIMEOUT_MS }
  );
  if (common.code !== 0 || !path.isAbsolute(common.stdout.trim())) {
    throw new Error('repository_unverified');
  }
  return path.dirname(realpathOf(common.stdout.trim()));
}
