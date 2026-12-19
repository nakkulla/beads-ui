/**
 * @import { MessageType } from '../protocol.js'
 */
import { isReadRequest } from '../data/channel-recovery.js';
import { MESSAGE_TYPES } from '../protocol.js';

const READS = new Set([
  'list-workspaces',
  'get-session-defaults',
  'difficulty-preview',
  'get-workspace-accounts',
  'get-worker-system-prompt',
  'conversation-settings-get',
  'controller-grade-table-get',
  'relay-defaults-get',
  'get-compare',
  'get-comments',
  'get-session-refs',
  'get-bead-timeline',
  'get-bead-prompt',
  'get-attempt-prompt',
  'page-bead-detail',
  'search-issues',
  'unsubscribe-list',
  ...[
    'worker-queue',
    'adr',
    'monitor-pipeline',
    'display-policy',
    'impl-presets',
    'model-visibility',
    'timing-settings',
    'automation-schedule',
    'session-log',
    'bead-detail',
    'auto-pool',
    'external-wait-settings',
    'limit-policy-settings',
    'codex-credits'
  ].flatMap((channel) => ['subscribe-' + channel, 'unsubscribe-' + channel])
]);
const LISTS = new Set([
  'ready-issues',
  'blocked-issues',
  'in-progress-issues',
  'resolved-issues',
  'closed-issues',
  'deferred-issues',
  'issue-detail'
]);
const ENDPOINTS = new Set([
  '/api/config',
  '/api/doc',
  '/api/maintenance/report',
  '/api/maintenance/schedule-settings',
  '/api/repo-ops-log',
  '/api/repo-ops-script',
  '/api/claude-usage',
  '/api/codex-usage',
  '/api/agy-usage'
]);
const POSTS = new Set([
  '/api/maintenance/open',
  '/api/maintenance/decide',
  '/api/maintenance/tidy-learnings',
  '/api/maintenance/schedule-settings',
  '/api/maintenance/cleanup-settings',
  '/api/account-login',
  ...['claude', 'codex', 'agy'].flatMap((provider) =>
    ['switch', 'remove'].map((op) => '/api/' + provider + '-account/' + op)
  )
]);
export const READ_ONLY =
  '조회 전용입니다. 변경하려면 ‘이 화면으로 작업’을 선택하세요.';

// The injected fetch and the shared dashboard socket live in one document.
// Neither the URL nor browser storage can supply the writer.
/** @typedef {(key: string, transmit: () => Promise<any>) => Promise<any>} Writer */
/** @type {Writer|null} */
let write = null;

/** @param {Writer|null} writer */
export function bindWriter(writer) {
  write = writer;
}

/**
 * Connection-local selection is the only non-read message in comparison. Never infer
 * permission from a prefix, a query parameter or an earlier response.
 *
 * @param {(type: MessageType,payload?:unknown) => Promise<any>} send
 */
export function previewSend(send) {
  /**
   * @param {string} type
   * @param {unknown} [payload]
   */
  return async (type, payload) => {
    const body = /** @type {Record<string,unknown>|undefined} */ (payload);
    if (
      type === 'set-workspace' &&
      body &&
      typeof body.path === 'string' &&
      body.path &&
      Object.keys(body).length === 1
    ) {
      return send(type, { path: body.path });
    }
    if (
      type === 'subscribe-list' &&
      typeof body?.type === 'string' &&
      LISTS.has(body.type)
    ) {
      return send(type, payload);
    }
    const message = /** @type {MessageType} */ (type);
    if (READS.has(type)) {
      return send(message, payload);
    }
    if (write && MESSAGE_TYPES.includes(message)) {
      if (!isReadRequest(type)) {
        return write(JSON.stringify([type, payload]), () =>
          send(message, payload)
        );
      }
      if (type.endsWith('-preview')) {
        return send(message, payload);
      }
    }
    throw new Error(READ_ONLY);
  };
}

/**
 * Reads forward only the URL and cancellation signal. No Request object, method
 * override, ambient request body or redirect may bypass the allowlist.
 *
 * @param {typeof fetch} fetcher
 * @param {string} origin
 * @returns {typeof fetch}
 */
export function previewFetch(fetcher, origin) {
  return async (input, init) => {
    if (typeof input !== 'string') {
      throw new Error(READ_ONLY);
    }
    const url = new URL(input, origin);
    if (url.origin !== origin || url.username || url.password) {
      throw new Error(READ_ONLY);
    }
    const path = url.pathname;
    if (
      write &&
      init?.method === 'POST' &&
      typeof init.body === 'string' &&
      (POSTS.has(path) ||
        /^\/api\/account-login\/[^/]+\/(code|cancel)$/.test(path) ||
        /^\/api\/worker\/human-wait\/[^/]+\/revive$/.test(path))
    ) {
      // All shared POST handlers consume JSON. Keep navigation guarded
      // through the body, even if headers arrived before a broken reply.
      return write(path, async () => {
        const response = await fetcher(url.href, {
          ...init,
          redirect: 'error',
          mode: 'same-origin'
        });
        await response.clone().json();
        return response;
      });
    }
    if (
      (init?.method ?? 'GET') !== 'GET' ||
      init?.body != null ||
      !(
        ENDPOINTS.has(path) ||
        (write && /^\/api\/account-login\/[^/]+$/.test(path))
      )
    ) {
      throw new Error(READ_ONLY);
    }
    return fetcher(url.href, {
      method: 'GET',
      redirect: 'error',
      mode: 'same-origin',
      cache: 'no-store',
      signal: init?.signal
    });
  };
}
