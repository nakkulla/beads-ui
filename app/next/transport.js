/**
 * @import { MessageType } from '../protocol.js'
 */

const READS = new Set([
  'list-workspaces',
  'get-session-defaults',
  'get-workspace-accounts',
  'get-worker-system-prompt',
  'conversation-settings-get',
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
export const READ_ONLY =
  '미리보기에서는 조회만 할 수 있습니다. 변경하려면 기존 화면으로 돌아가세요.';

/**
 * Connection-local selection is the only non-read message. Never infer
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
    if (!READS.has(type)) {
      throw new Error(READ_ONLY);
    }
    return send(/** @type {MessageType} */ (type), payload);
  };
}

/**
 * Forward only the URL and cancellation signal. No Request object, method
 * override, ambient request body or redirect may bypass the allowlist.
 *
 * @param {typeof fetch} fetcher
 * @param {string} origin
 * @returns {typeof fetch}
 */
export function previewFetch(fetcher, origin) {
  return async (input, init) => {
    if (
      typeof input !== 'string' ||
      (init?.method ?? 'GET') !== 'GET' ||
      init?.body != null
    ) {
      throw new Error(READ_ONLY);
    }
    const url = new URL(input, origin);
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      !ENDPOINTS.has(url.pathname)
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
