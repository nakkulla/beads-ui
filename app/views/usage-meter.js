import { html, nothing, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { repeat } from 'lit-html/directives/repeat.js';
import {
  departureStateOf,
  departuresOf,
  isLimitPolicySnapshot,
  limitPolicyStateOf
} from '../data/limit-policy-settings-store.js';
import { accountDisplayName } from '../utils/account-display-name.js';
import { activeLoginReturnStatus } from '../utils/active-login-return.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { errorText } from '../utils/error-text.js';
import { showToast } from '../utils/toast.js';

/**
 * @typedef {{ key: string, pct: number, resetsAt: string }} UsageWindow
 * @typedef {{ holds: { kind: unknown, model: string, resets_at: string | null, next_probe_at: string | null }[], pinned_runs: number }} AccountWorker
 * @typedef {{ key: string, number: number, email: string, policy_email: string | null, alias: string | null, plan: string | null, lastPlan: { value: string, observedAt: string } | null, active: boolean, status: string, windows: UsageWindow[], fetchedAt: string | null, ageSeconds: number | null, loginExpiresAt: string | null, loginHeld: boolean, isolated?: boolean, worker: AccountWorker }} UsageAccount
 * @typedef {{ save: boolean, switch: boolean, remove: boolean, restore: boolean, isolated_login?: boolean, provision?: boolean }} AccountCapabilities
 * @typedef {'session'|'both'} ClaudeReloginSteps
 * @typedef {{ steps?: ClaudeReloginSteps, key?: string, active?: true, email?: string, prepare?: true, machine?: true }} LoginOptions
 * @typedef {{ slot: string, email: string, isolated: string, shared: string, stage: string|null, action: 'choose'|'retry'|'wait'|'retry_shared'|null, authorization_id: string|null, revision: number, running: boolean }} Preparation
 * @typedef {{ id: string|null, action: 'code'|'cancel', outcome: 'sending'|'sent'|'unconfirmed' }} ApprovalRequest
 * @typedef {{ available: boolean, windows: UsageWindow[], ageSeconds: number | null, accounts: UsageAccount[], receivedAtMs: number, held: boolean, capabilities: AccountCapabilities | null, active_state?: string }} ProviderSnapshot
 * @typedef {{ key: string, label: string, endpoint: string, switch_endpoint: string, remove_endpoint: string, login_tools: string }} ProviderDescriptor
 * @typedef {{ number: number, key: string, name: string }} RemoveTarget
 * @typedef {{ kind: 'ok' | 'warn' | 'error', text: string } | { kind: 'confirm', text: string, key: string | null } | { kind: 'remove_confirm', text: string, target: RemoveTarget }} RowMessage
 * @typedef {{
 *   provider: string,
 *   mode: 'relogin' | 'add',
 *   phase: 'account' | 'session',
 *   number: number | null,
 *   login_id: string | null,
 *   state: string,
 *   url: string | null,
 *   user_code: string | null,
 *   needs_code: boolean,
 *   code: string,
 *   busy: boolean,
 *   copied: boolean,
 *   error_text: string | null,
 *   options: LoginOptions,
 *   preparation: Preparation|null,
 *   preparation_error: string|null,
 *   preparation_phase: string|null,
 *   preparation_elapsed_seconds: number,
 *   approval_request: ApprovalRequest|null
 * }} LoginPanel
 * @typedef {{ kind: 'ok', snapshot: ProviderSnapshot } | { kind: 'empty' } | { kind: 'error' }} ProviderRead
 * @typedef {import('../data/limit-policy-settings-store.js').LimitPolicySettingsState} LimitPolicySettingsState
 * @typedef {{
 *   store: { get: () => LimitPolicySettingsState|null, set?: (state: LimitPolicySettingsState|null) => void, subscribe?: (fn: () => void) => () => void },
 *   transport: (type: any, payload?: unknown) => Promise<any>,
 *   toast?: (message: string, kind?: string) => void
 * }} LimitPolicyBinding
 */

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
];

const CARD_ID = 'usage-meter-card';
// Body-level host of the open card and its scrim. The header carries a
// `backdrop-filter`, which makes it the containing block of every
// `position: fixed` descendant: rendered inside the mount, the mobile bottom
// sheet anchored `bottom: 0` to the header and grew upward out of the viewport.
const LAYER_ID = 'usage-meter-layer';
const STALE_AGE_SECONDS = 600;
const POLL_MS = 60_000;
const RELOGIN_STATUSES = ['token_expired', 'relogin_required'];
// A still-working login whose refresh token ends within this window shows its
// expiry and [재로그인] ahead of time (UI-ja45).
const LOGIN_EXPIRY_NOTICE_MS = 3 * 24 * 60 * 60 * 1000;
const UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const LOGIN_POLL_MS = 2_000;
const LOGIN_END_STATES = ['done', 'failed', 'cancelled', 'expired'];
const ERROR_CODE_RE = /^[a-z][a-z0-9_]*$/;
const AGY_RESTORE_PENDING_TEXT =
  '재로그인 복귀가 필요합니다. agy-auth list --json에서 checkpoint.owner를 확인하고 agy-auth restore --owner <표지>를 실행하세요.';

/**
 * Why a login session failed, keyed by the server's `error` code
 * (UI-xm29 §4.6); `not_found` names the provider's tools at render time.
 *
 * @type {Record<string, string>}
 */
const LOGIN_FAILURE_TEXT = {
  device_auth_unavailable: '기기 코드 로그인을 시작하지 못함',
  login_url_missing: '로그인 링크를 받지 못함',
  login_incomplete: '로그인이 끝나지 않음',
  switch_in_flight: '계정 전환 중이라 저장하지 못함 — 잠시 뒤 다시 시도',
  cleanup_incomplete: '로그인 창·프로세스를 정리하지 못함',
  unsupported_account: '지원하지 않는 계정',
  account_not_found: '목록에서 계정을 찾지 못함',
  import_failed: '계정을 목록에 넣지 못함',
  active_auth_update_failed: '활성 로그인을 새 자격으로 바꾸지 못함',
  import_unverified: '넣은 계정을 목록에서 확인하지 못함',
  account_list_unavailable: '계정 목록을 읽지 못함',
  tmux_failed: '로그인 창을 열지 못함',
  invalid_output: '로그인 도구의 출력을 읽지 못함',
  login_not_found: '로그인 세션이 이미 끝남',
  busy: 'agy 실행·대화 창이 있거나 계정 변경 중 — 끝난 뒤 다시 시도',
  active_account_mismatch: '로그인 창의 이메일과 활성 슬롯의 이메일이 다릅니다',
  active_unsaved: '먼저 현재 활성 agy 계정을 저장하세요',
  not_signed_in: '먼저 현재 활성 agy 계정에 로그인하세요',
  checkpoint_failed: '현재 활성 agy 계정의 복귀 기록을 만들지 못함',
  save_failed: '로그인한 계정을 슬롯으로 저장하지 못함',
  invalid_email: '로그인할 이메일을 입력하세요',
  account_in_other_slot: '같은 이메일이 다른 agy 자리에 저장되어 있습니다',
  account_mismatch:
    '입력한 이메일과 로그인한 계정이 다릅니다. Google에서 대상 계정을 다시 선택하세요',
  login_unverified:
    '로그인한 계정의 사용량을 확인하지 못했습니다. 준비 상태를 다시 확인하세요',
  login_code_expired: '인증 코드의 유효 시간이 지났습니다. 새 링크를 받으세요',
  login_code_rejected:
    'Google에서 인증 코드를 거절했습니다. 새 링크를 받으세요',
  login_start_timeout:
    '로그인 링크를 준비하는 데 시간이 초과되었습니다. 확인이 끝나면 다시 시작하세요',
  login_prompt_unsupported:
    '코드를 입력할 수 있는 로그인 화면이 열리지 않았습니다. Agy 실행기와 agy-auth의 지원 버전을 확인하세요',
  login_store_mismatch:
    '예상한 위치에 로그인 정보가 저장되지 않았습니다. 공용 전환용 로그인 저장을 다시 시도하세요',
  shared_check_failed:
    '공용 전환용 사본을 확인하지 못했습니다. 사본을 다시 확인하거나 새로 인증하세요',
  keychain_unavailable: '이 agy 자리의 키체인을 열지 못했습니다',
  provision_unsupported:
    'Agy 실행기와 agy-auth를 계정 준비 기능이 있는 판본으로 업데이트한 뒤 다시 확인하세요',
  provision_in_use:
    '이 자리를 준비하는 다른 서버의 작업이 끝난 뒤 다시 확인하세요',
  provision_record_unavailable:
    '준비 기록을 읽거나 저장하지 못했습니다. 다시 확인하세요',
  provision_response_invalid:
    '준비 결과를 확인하지 못했습니다. 현재 상태를 다시 확인하세요',
  provision_stalled:
    '두 용도의 준비를 확인하지 못했습니다. 현재 상태를 다시 확인하세요',
  checkpoint_pending: '공용 로그인 복귀가 끝난 뒤 다시 확인하세요',
  restore_pending: '계정 상태를 복구하고 있습니다. 잠시 뒤 다시 확인하세요',
  not_supported: '이 도구는 아직 계정 추가를 지원하지 않음'
};

/**
 * Why a pasted Claude code was refused, keyed by the server's `error` code.
 *
 * @type {Record<string, string>}
 */
const CODE_ERROR_TEXT = {
  invalid_code: '코드 형식이 맞지 않음',
  code_not_supported: '이 로그인은 코드를 받지 않음',
  code_already_sent: '코드를 이미 보냄',
  not_awaiting_code: '지금은 코드를 받지 않음',
  code_send_failed: '코드를 넣지 못함',
  login_not_found: '로그인 세션이 이미 끝남',
  stale_authorization:
    '이전 승인 요청이 끝났습니다. 현재 단계의 코드를 입력하세요'
};

/**
 * The `error` code of a response body, or null when it carries none the card
 * may show.
 *
 * @param {any} body
 * @returns {string | null}
 */
function errorCodeOf(body) {
  return body &&
    typeof body.error === 'string' &&
    ERROR_CODE_RE.test(body.error)
    ? body.error
    : null;
}

/**
 * The failure sentence of a login start or session end (UI-xm29 §4.6). An
 * unknown code is shown as is; a body without one says only that it failed.
 *
 * @param {ProviderDescriptor} provider
 * @param {any} body - The start response or the session status.
 * @returns {string}
 */
export function loginFailureText(provider, body) {
  const code = errorCodeOf(body);
  const message =
    body && typeof body.message === 'string' && body.message.length > 0
      ? body.message
      : null;
  if (code === 'identity_mismatch') {
    const email =
      body && typeof body.logged_in_email === 'string' && body.logged_in_email
        ? body.logged_in_email
        : null;
    return email === null
      ? '다른 계정으로 로그인됨 — 저장하지 않음'
      : `${email}로 로그인됨 — 다른 계정`;
  }
  if (code === 'not_found') {
    return `로그인 실패 — 도구를 찾지 못함 (${provider.login_tools})`;
  }
  if (code === 'restore_failed') {
    return `원래 agy 계정으로 복귀하지 못함${message === null ? '' : ` — ${message}`}`;
  }
  if (code === 'restore_pending') {
    return AGY_RESTORE_PENDING_TEXT;
  }
  if (code === 'login_failed') {
    const hint =
      provider.key === 'codex'
        ? ' · Mac 터미널에서 codex-auth login으로 로그인하세요'
        : '';
    return `로그인 실패${message === null ? '' : ` — ${message}`}${hint}`;
  }
  if (code === null) {
    return '로그인 실패';
  }
  return `로그인 실패 — ${LOGIN_FAILURE_TEXT[code] ?? code}`;
}

/**
 * The row or section message a finished login leaves behind.
 *
 * @param {ProviderDescriptor} provider
 * @param {any} status - The final session status.
 * @param {string} name - The account's display name for a success.
 * @returns {RowMessage}
 */
function loginEndMessage(provider, status, name) {
  if (
    provider.key === 'claude' &&
    status.phase === 'session' &&
    status.result?.outcome === 'added'
  ) {
    if (status.state === 'done') {
      return { kind: 'ok', text: `추가됨 · 세션 로그인 완료 — ${name}` };
    }
    return {
      kind: 'warn',
      text: `계정 추가됨 · 세션 로그인 미완료 — cswap session login ${status.result.number}`
    };
  }
  if (status.state === 'done') {
    const added = status.result?.outcome === 'added';
    return { kind: 'ok', text: `${added ? '추가됨' : '로그인됨'} — ${name}` };
  }
  if (
    status.phase === 'session' &&
    status.result?.outcome === 'updated' &&
    status.message
  ) {
    return { kind: 'warn', text: status.message };
  }
  if (status.state === 'cancelled') {
    return { kind: 'warn', text: '로그인 취소됨' };
  }
  if (status.state === 'expired') {
    return {
      kind: 'error',
      text: '로그인 시간 초과(15분) — 다시 시도하세요'
    };
  }
  return { kind: 'error', text: loginFailureText(provider, status) };
}

/**
 * Why a remove request was refused (UI-xm29 §4.4-3 blocks and the request
 * errors). Confirmation cannot pass any of these.
 *
 * @param {any} body
 * @returns {string}
 */
function removeRefusalText(body) {
  const code = errorCodeOf(body);
  if (code === 'account_in_use') {
    const in_use = Array.isArray(body.in_use)
      ? body.in_use.filter(
          (/** @type {unknown} */ id) => typeof id === 'string'
        )
      : [];
    return `실행 중인 워커가 이 계정을 사용 중이라 지울 수 없음${
      in_use.length > 0 ? ` (${in_use.join(', ')})` : ''
    }`;
  }
  /** @type {Record<string, string>} */
  const sentences = {
    account_active: '활성 계정은 지울 수 없음',
    in_use_unchecked: '실행 중 사용 여부를 확인하지 못해 지우지 않음',
    account_changed: '계정 목록이 바뀌어 지우지 않음 — 목록을 다시 읽었습니다',
    switch_in_flight: '계정 전환 중 — 잠시 뒤 다시 시도',
    account_list_unavailable: '계정 목록을 읽지 못해 지우지 않음',
    not_found: '삭제 도구를 찾지 못함'
  };
  if (code !== null && sentences[code] !== undefined) {
    return sentences[code];
  }
  if (code === 'remove_failed') {
    const message =
      typeof body.message === 'string' && body.message.length > 0
        ? ` — ${body.message}`
        : '';
    return `삭제 실패${message}`;
  }
  return `삭제 실패${code === null ? '' : ` — ${code}`}`;
}

/**
 * The confirm line of a remove: the settings that still name the account
 * (`평소 계정 · 저장소 2곳 고정 · 허용 목록`), the repos that could not be read,
 * and the note that a removed usual account stops the automatic return
 * (UI-xm29 §4.4-7) — or a bare `삭제할까요?` when nothing names it.
 *
 * @param {unknown} refs_input
 * @param {unknown} unchecked_input
 * @returns {string}
 */
export function removeConfirmText(refs_input, unchecked_input) {
  const refs = Array.isArray(refs_input) ? refs_input : [];
  /** @param {string} kind */
  const count = (kind) =>
    refs.filter((ref) => ref && typeof ref === 'object' && ref.kind === kind)
      .length;
  /** @type {string[]} */
  const parts = [];
  const is_default = count('default_account') > 0;
  if (is_default) {
    parts.push('평소 계정');
  }
  const pins = count('workspace_pin');
  if (pins > 0) {
    parts.push(`저장소 ${pins}곳 고정`);
  }
  if (count('active_allow_list') > 0) {
    parts.push('허용 목록');
  }
  const policies = count('workspace_policy');
  if (policies > 0) {
    parts.push(`저장소 ${policies}곳 한도 정책`);
  }
  const unchecked =
    typeof unchecked_input === 'number' &&
    Number.isInteger(unchecked_input) &&
    unchecked_input > 0
      ? unchecked_input
      : 0;
  if (unchecked > 0) {
    parts.push(`저장소 ${unchecked}곳 확인 못 함`);
  }
  if (parts.length === 0) {
    return '삭제할까요?';
  }
  const note = is_default ? ' 평소 계정이 사라지면 자동 복귀가 멈춥니다.' : '';
  return `${parts.join(' · ')} — 그래도 삭제할까요?${note}`;
}

/**
 * POST a JSON body and read the JSON answer whatever the HTTP status; a
 * network or parse failure is null.
 *
 * @param {string} url
 * @param {unknown} body
 * @param {boolean} [keepalive]
 * @returns {Promise<any>}
 */
async function postJson(url, body, keepalive = false) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(keepalive ? { keepalive } : {})
    });
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Format a number as two decimal digits.
 *
 * @param {number} value
 */
function pad(value) {
  return String(value).padStart(2, '0');
}

/**
 * Format time remaining using cswap's compact day/hour/minute vocabulary.
 *
 * @param {number} reset_ms
 * @param {number} now_ms
 */
function formatCountdown(reset_ms, now_ms) {
  const total_minutes = Math.max(0, Math.ceil((reset_ms - now_ms) / 60_000));
  const days = Math.floor(total_minutes / (24 * 60));
  const hours = Math.floor((total_minutes % (24 * 60)) / 60);
  const minutes = total_minutes % 60;
  if (days > 0) {
    return `${days}d${hours > 0 ? ` ${hours}h` : ''}`;
  }
  if (hours > 0) {
    return `${hours}h${minutes > 0 ? ` ${minutes}m` : ''}`;
  }
  return `${minutes}m`;
}

/**
 * Format a reset as its local clock: `HH:MM` on the same day, `Mon D HH:MM`
 * otherwise. Unparseable input is empty.
 *
 * @param {string} resets_at
 * @param {number} [now_ms]
 */
export function formatResetClock(resets_at, now_ms = Date.now()) {
  const reset_ms = Date.parse(resets_at);
  if (!Number.isFinite(reset_ms)) {
    return '';
  }
  const reset = new Date(reset_ms);
  const now = new Date(now_ms);
  const clock = `${pad(reset.getHours())}:${pad(reset.getMinutes())}`;
  const same_day =
    reset.getFullYear() === now.getFullYear() &&
    reset.getMonth() === now.getMonth() &&
    reset.getDate() === now.getDate();
  return same_day
    ? clock
    : `${MONTH_NAMES[reset.getMonth()]} ${reset.getDate()} ${clock}`;
}

/**
 * Format a reset as `countdown · local time` at render time.
 *
 * @param {string} resets_at
 * @param {number} [now_ms]
 */
export function formatResetTime(resets_at, now_ms = Date.now()) {
  const reset_ms = Date.parse(resets_at);
  if (!Number.isFinite(reset_ms)) {
    return '';
  }
  return `${formatCountdown(reset_ms, now_ms)} · ${formatResetClock(resets_at, now_ms)}`;
}

/**
 * Format a snapshot age with the card's second/minute/hour vocabulary.
 *
 * @param {number} age_seconds
 */
export function formatAge(age_seconds) {
  const seconds = Math.max(0, Math.floor(age_seconds));
  if (seconds < 60) {
    return `${seconds}초 전`;
  }
  if (seconds < 3_600) {
    return `${Math.floor(seconds / 60)}분 전`;
  }
  return `${Math.floor(seconds / 3_600)}시간 전`;
}

/**
 * The expiry notice of a working login whose refresh token ends within
 * `LOGIN_EXPIRY_NOTICE_MS`, already-passed included; null when the expiry is
 * unknown or further away.
 *
 * @param {string | null} login_expires_at
 * @param {number} now_ms
 * @returns {string | null}
 */
export function loginExpiryNotice(login_expires_at, now_ms) {
  if (login_expires_at === null) {
    return null;
  }
  const expires_ms = Date.parse(login_expires_at);
  if (!Number.isFinite(expires_ms)) {
    return null;
  }
  if (expires_ms - now_ms > LOGIN_EXPIRY_NOTICE_MS) {
    return null;
  }
  if (expires_ms <= now_ms) {
    return '로그인 만료 지남';
  }
  return `로그인 만료 ${formatCountdown(expires_ms, now_ms)}`;
}

const WARN_PCT = 60;

/** Windows the collapsed header always draws; the rest wait for `WARN_PCT`. */
const HEADER_BASE_WINDOW_KEYS = new Set(['5h', '7d', 'Fable']);

/**
 * @param {number} pct
 */
function colorClass(pct) {
  if (pct >= 85) {
    return 'usage-meter__window--danger';
  }
  if (pct >= WARN_PCT) {
    return 'usage-meter__window--warn';
  }
  return 'usage-meter__window--success';
}

/**
 * @param {unknown} pct
 */
function clampPct(pct) {
  const raw_pct = typeof pct === 'number' && Number.isFinite(pct) ? pct : 0;
  return Math.min(100, Math.max(0, raw_pct));
}

/**
 * Split a provider's windows into the ones the collapsed header draws and the
 * ones it leaves to the group tooltip, both in source order. The header keeps
 * 5h, 7d, and Fable plus any other window at `WARN_PCT` or above. If none of
 * those base keys are present, it draws every eligible window. agy's scoped
 * Claude·GPT windows always go to the tooltip. The card keeps every window.
 *
 * @param {UsageWindow[]} windows
 * @param {string} provider_key
 * @returns {{ shown: UsageWindow[], hidden: UsageWindow[] }}
 */
export function splitHeaderWindows(windows, provider_key) {
  const has_base_window = windows.some((window) =>
    HEADER_BASE_WINDOW_KEYS.has(window.key)
  );
  /** @type {UsageWindow[]} */
  const shown = [];
  /** @type {UsageWindow[]} */
  const hidden = [];
  for (const window of windows) {
    if (provider_key === 'agy' && window.key.startsWith('Claude·GPT ')) {
      hidden.push(window);
      continue;
    }
    if (
      !has_base_window ||
      HEADER_BASE_WINDOW_KEYS.has(window.key) ||
      clampPct(window.pct) >= WARN_PCT
    ) {
      shown.push(window);
    } else {
      hidden.push(window);
    }
  }
  return { shown, hidden };
}

/**
 * The group tooltip naming the windows the header left out, or an empty
 * string (no tooltip) when nothing is hidden.
 *
 * @param {UsageWindow[]} hidden
 * @returns {string}
 */
function hiddenWindowsTitle(hidden) {
  if (hidden.length === 0) {
    return '';
  }
  return hidden
    .map((window) => `${window.key} ${clampPct(window.pct)}%`)
    .join(' · ');
}

/** @type {ProviderDescriptor[]} */
const PROVIDERS = [
  {
    key: 'claude',
    label: 'Claude',
    endpoint: '/api/claude-usage',
    switch_endpoint: '/api/claude-account/switch',
    remove_endpoint: '/api/claude-account/remove',
    login_tools: 'cswap·tmux'
  },
  {
    key: 'codex',
    label: 'Codex',
    endpoint: '/api/codex-usage',
    switch_endpoint: '/api/codex-account/switch',
    remove_endpoint: '/api/codex-account/remove',
    login_tools: 'codex·codex-auth'
  },
  {
    key: 'agy',
    label: 'agy',
    endpoint: '/api/agy-usage',
    switch_endpoint: '/api/agy-account/switch',
    remove_endpoint: '/api/agy-account/remove',
    login_tools: 'agy·agy-auth·tmux'
  }
];

/**
 * The account actions a provider reports it can do (agy-runtime §3.5), or
 * null when it reports none — Claude and Codex, which can do all of them.
 *
 * @param {unknown} input
 * @returns {AccountCapabilities | null}
 */
function normalizeCapabilities(input) {
  if (!input || typeof input !== 'object') {
    return null;
  }
  const capabilities = /** @type {any} */ (input);
  return {
    save: capabilities.save === true,
    switch: capabilities.switch === true,
    remove: capabilities.remove === true,
    restore: capabilities.restore === true,
    ...(capabilities.isolated_login === true ? { isolated_login: true } : {}),
    ...(capabilities.provision === true ? { provision: true } : {})
  };
}

/**
 * Whether a provider's card may offer one account action; a provider that
 * reports no capabilities offers every action.
 *
 * @param {ProviderSnapshot} snapshot
 * @param {keyof AccountCapabilities} action
 */
function canDo(snapshot, action) {
  return snapshot.capabilities === null || snapshot.capabilities[action];
}

/**
 * @param {ProviderSnapshot} snapshot
 * @param {UsageAccount} account
 */
function canReloginAgy(snapshot, account) {
  return (
    account.active ||
    snapshot.capabilities?.restore === true ||
    (account.alias !== null &&
      (snapshot.capabilities?.isolated_login === true ||
        snapshot.capabilities?.provision === true ||
        account.isolated !== undefined))
  );
}

/**
 * Whether Worker runs pin their own agy account here, so the active slot is
 * only the machine login.
 *
 * @param {ProviderDescriptor} provider
 * @param {ProviderSnapshot} snapshot
 */
function isolatedAgy(provider, snapshot) {
  return (
    provider.key === 'agy' && snapshot.capabilities?.isolated_login === true
  );
}

/**
 * Keep only the windows the meter can actually draw.
 *
 * @param {unknown[]} input
 * @returns {UsageWindow[]}
 */
function normalizeWindows(input) {
  /** @type {UsageWindow[]} */
  const windows = [];
  for (const candidate of input) {
    if (!candidate || typeof candidate !== 'object') {
      continue;
    }
    const window = /** @type {any} */ (candidate);
    if (typeof window.key !== 'string' || window.key.length === 0) {
      continue;
    }
    if (typeof window.pct !== 'number' || !Number.isFinite(window.pct)) {
      continue;
    }
    windows.push({
      key: window.key,
      pct: window.pct,
      resetsAt: typeof window.resetsAt === 'string' ? window.resetsAt : ''
    });
  }
  return windows;
}

/**
 * Normalize one `accounts[]` row; a row that does not match the contract is
 * dropped so a malformed row never removes the rest of the card.
 *
 * @param {unknown} input
 * @returns {UsageAccount | null}
 */
function normalizeAccountRow(input) {
  if (!input || typeof input !== 'object') {
    return null;
  }
  const row = /** @type {any} */ (input);
  if (!Number.isInteger(row.number) || row.number <= 0) {
    return null;
  }
  if (typeof row.email !== 'string' || row.email.length === 0) {
    return null;
  }
  if (typeof row.status !== 'string' || row.status.length === 0) {
    return null;
  }
  if (typeof row.active !== 'boolean' || !Array.isArray(row.windows)) {
    return null;
  }
  const observed_at = utcTimestampOf(row.lastPlan?.observedAt);
  return {
    key:
      typeof row.key === 'string' && row.key.length > 0 ? row.key : row.email,
    number: row.number,
    email: row.email,
    policy_email:
      typeof row.policy_email === 'string' && row.policy_email.trim() !== ''
        ? row.policy_email
        : null,
    alias:
      typeof row.alias === 'string' && row.alias.length > 0 ? row.alias : null,
    plan: typeof row.plan === 'string' && row.plan.length > 0 ? row.plan : null,
    lastPlan:
      observed_at && typeof row.lastPlan.value === 'string'
        ? { value: row.lastPlan.value, observedAt: observed_at }
        : null,
    active: row.active,
    status: row.status,
    windows: normalizeWindows(row.windows),
    fetchedAt: typeof row.fetchedAt === 'string' ? row.fetchedAt : null,
    ageSeconds:
      typeof row.ageSeconds === 'number' && Number.isFinite(row.ageSeconds)
        ? row.ageSeconds
        : null,
    loginExpiresAt: utcTimestampOf(row.loginExpiresAt),
    loginHeld: row.loginHeld === true,
    ...(typeof row.isolated === 'boolean' ? { isolated: row.isolated } : {}),
    worker: normalizeWorker(row.worker)
  };
}

/**
 * What the Worker holds and runs on an agy account (UI-3drb §5). An answer
 * without it, or a malformed one, has nothing to draw.
 *
 * @param {any} input
 * @returns {AccountWorker}
 */
function normalizeWorker(input) {
  const holds = Array.isArray(input?.holds) ? input.holds : [];
  return {
    holds: holds
      .filter(
        (/** @type {any} */ hold) =>
          typeof hold?.model === 'string' && hold.model.length > 0
      )
      .map((/** @type {any} */ hold) => ({
        kind: hold.kind,
        model: hold.model,
        resets_at: timestampOfMs(hold.resets_at),
        next_probe_at: timestampOfMs(hold.next_probe_at)
      })),
    pinned_runs:
      Number.isInteger(input?.pinned_runs) && input.pinned_runs > 0
        ? input.pinned_runs
        : 0
  };
}

/**
 * The timestamp text the clocks format, from the epoch milliseconds a Worker
 * record keeps.
 *
 * @param {unknown} ms
 * @returns {string | null}
 */
function timestampOfMs(ms) {
  if (typeof ms !== 'number') {
    return null;
  }
  const at = new Date(ms);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

/**
 * The status lines of one agy account's Worker state: a line per hold, then
 * the runs pinned to the account.
 *
 * @param {AccountWorker} worker
 * @param {number} now_ms
 * @returns {string[]}
 */
function workerLines(worker, now_ms) {
  const lines = worker.holds.map((hold) => {
    const kind =
      hold.kind === 'outage'
        ? '(장애)'
        : hold.kind === 'credential'
          ? '(로그인)'
          : '';
    const at =
      hold.resets_at !== null && Date.parse(hold.resets_at) > now_ms
        ? hold.resets_at
        : hold.next_probe_at;
    const next =
      at === null ? '확인 대기' : `${formatResetClock(at, now_ms)} 이후 확인`;
    return `Worker 보류${kind} · ${hold.model} · ${next}`;
  });
  if (worker.pinned_runs > 0) {
    lines.push(`Worker 실행 ${worker.pinned_runs}건이 이 계정 사용 중`);
  }
  return lines;
}

/**
 * Keep only a UTC timestamp naming a real calendar
 * instant, else null; `Date.parse` alone rolls `2026-02-29` over to March 1.
 *
 * @param {unknown} input
 * @returns {string | null}
 */
function utcTimestampOf(input) {
  if (typeof input !== 'string' || !UTC_TIMESTAMP_RE.test(input)) {
    return null;
  }
  const ms = Date.parse(input);
  if (!Number.isFinite(ms)) {
    return null;
  }
  return new Date(ms).toISOString().slice(0, 19) === input.slice(0, 19)
    ? input
    : null;
}

/**
 * Collapse one usage response into what the header and the card render. A
 * provider stays visible when either the active account or at least one
 * account row is usable.
 *
 * @param {unknown} input
 * @param {number} received_at_ms
 * @returns {ProviderSnapshot | null}
 */
function normalizeSnapshot(input, received_at_ms) {
  if (!input || typeof input !== 'object') {
    return null;
  }
  const payload = /** @type {any} */ (input);
  /** @type {UsageAccount[]} */
  const accounts = [];
  if (Array.isArray(payload.accounts)) {
    for (const row of payload.accounts) {
      const account = normalizeAccountRow(row);
      if (account) {
        accounts.push(account);
      }
    }
  }
  const available =
    payload.available === true && Array.isArray(payload.windows);
  const capabilities = normalizeCapabilities(payload.capabilities);
  const active_state =
    typeof payload.active_state === 'string' ? payload.active_state : undefined;
  if (
    !available &&
    accounts.length === 0 &&
    !capabilities?.isolated_login &&
    !capabilities?.provision &&
    active_state === undefined
  ) {
    return null;
  }
  return {
    available,
    windows: available ? normalizeWindows(payload.windows) : [],
    ageSeconds:
      typeof payload.ageSeconds === 'number' &&
      Number.isFinite(payload.ageSeconds)
        ? payload.ageSeconds
        : null,
    accounts,
    receivedAtMs: received_at_ms,
    held: false,
    capabilities,
    ...(active_state === undefined ? {} : { active_state })
  };
}

/** @param {ProviderSnapshot} snapshot */
function canOpenAccountCard(snapshot) {
  return (
    snapshot.accounts.length > 0 ||
    snapshot.capabilities?.isolated_login === true ||
    snapshot.capabilities?.provision === true ||
    snapshot.active_state !== undefined
  );
}

/**
 * Separate an empty-but-successful provider response from a failed lookup.
 *
 * The two collapse to the same `available: false` shape on the wire, but only
 * a failure may keep the previous snapshot on screen: the server attaches
 * `accounts[]` to every payload it could parse, so a missing array is the tool
 * itself failing (`cswap`/`codex-auth` non-zero, killed at the route timeout,
 * unparsable stdout), while an empty array is a provider that genuinely
 * manages no account.
 *
 * @param {unknown} input
 * @param {number} received_at_ms
 * @returns {ProviderRead}
 */
function readPayload(input, received_at_ms) {
  if (!input || typeof input !== 'object') {
    return { kind: 'error' };
  }
  const snapshot = normalizeSnapshot(input, received_at_ms);
  if (snapshot) {
    return { kind: 'ok', snapshot };
  }
  return Array.isArray(/** @type {any} */ (input).accounts)
    ? { kind: 'empty' }
    : { kind: 'error' };
}

/**
 * Seconds since the snapshot's measurement, counting the time it has been held
 * on screen. The server's `ageSeconds` is fixed at fetch time, so without this
 * a held snapshot would keep claiming the age it had when it arrived.
 *
 * @param {ProviderSnapshot} snapshot
 * @param {number} now_ms
 */
function effectiveAgeSeconds(snapshot, now_ms) {
  const measured = snapshot.ageSeconds === null ? 0 : snapshot.ageSeconds;
  return measured + Math.max(0, now_ms - snapshot.receivedAtMs) / 1_000;
}

/**
 * What a snapshot renders as right now. A held snapshot keeps its numbers only
 * while they are fresh enough to act on; past the stale bound it degrades to
 * the provider's empty state, so the header group keeps its place without
 * presenting a long-dead measurement as current.
 *
 * @param {ProviderSnapshot} snapshot
 * @param {number} now_ms
 */
function displaySnapshot(snapshot, now_ms) {
  if (!snapshot.held) {
    return snapshot;
  }
  if (effectiveAgeSeconds(snapshot, now_ms) <= STALE_AGE_SECONDS) {
    return snapshot;
  }
  return { ...snapshot, available: false, windows: [], accounts: [] };
}

/**
 * Whether a snapshot reads as stale right now, and the note its tooltips add.
 * A held snapshot is stale from the first failed poll, however young its
 * measurement was: the number stopped tracking the provider.
 *
 * @param {ProviderSnapshot} snapshot
 * @param {number} now_ms
 * @returns {{ stale: boolean, stale_note: string }}
 */
function staleOf(snapshot, now_ms) {
  const age_seconds = effectiveAgeSeconds(snapshot, now_ms);
  const stale =
    snapshot.available && (snapshot.held || age_seconds > STALE_AGE_SECONDS);
  return {
    stale,
    stale_note: stale ? `${Math.floor(age_seconds / 60)}분 전 측정` : ''
  };
}

/**
 * Row-message key: the tool number is unique per provider, the email is not.
 *
 * @param {string} provider_key
 * @param {number} account_number
 */
function rowKey(provider_key, account_number) {
  return `${provider_key}:${account_number}`;
}

/**
 * Agy uses slot keys for actions, but only saved slots with a policy email
 * can be named in settings.
 *
 * @param {string} provider_key
 * @param {UsageAccount} account
 */
function policyKey(provider_key, account) {
  if (provider_key === 'agy') {
    return account.alias === null ? null : account.policy_email;
  }
  return account.key;
}

/**
 * Order one provider's account rows the way the settings dialog orders its
 * switch list: the default account first, then the `accounts` allow list in
 * its order, then the rest by number. The active account keeps its place, so
 * a switch never moves a row. Without a settings entry the server order stays.
 *
 * @param {string} provider_key
 * @param {UsageAccount[]} accounts
 * @param {{ default_account?: string|null, accounts?: unknown }|null} entry
 * @returns {UsageAccount[]}
 */
function orderAccounts(provider_key, accounts, entry) {
  if (!entry) {
    return accounts;
  }
  /** @type {Map<string|null, number>} */
  const rank = new Map();
  if (
    typeof entry.default_account === 'string' &&
    entry.default_account !== ''
  ) {
    rank.set(entry.default_account, 0);
  }
  if (Array.isArray(entry.accounts)) {
    for (const key of entry.accounts) {
      if (typeof key === 'string' && !rank.has(key)) {
        rank.set(key, rank.size);
      }
    }
  }
  return [...accounts].sort((a, b) => {
    const rank_a = rank.get(policyKey(provider_key, a));
    const rank_b = rank.get(policyKey(provider_key, b));
    if (rank_a !== undefined && rank_b !== undefined && rank_a !== rank_b) {
      return rank_a - rank_b;
    }
    if (rank_a !== undefined && rank_b === undefined) {
      return -1;
    }
    if (rank_a === undefined && rank_b !== undefined) {
      return 1;
    }
    return a.number - b.number;
  });
}

/**
 * Render and poll independent provider usage snapshots.
 *
 * With the active-login settings bound (at creation or later through
 * `bindLimitPolicy`), each provider section says `자동 전환 켬/끔 · default
 * <이름>` and the active row can show how it switched and when it can return.
 * Each row with a policy key gets a ★ that makes it the default account, or
 * clears the default when it already is (UI-32oq §4.4). Without a settings
 * snapshot neither is drawn (fail-quiet).
 *
 * @param {HTMLElement} mount_element
 * @param {{ limitPolicy?: LimitPolicyBinding, onAccountChange?: () => void }} [options]
 */
export function createUsageMeter(mount_element, options = {}) {
  /** @type {Map<string, string>} */
  const active_accounts = new Map();
  let destroyed = false;
  /** @type {LimitPolicyBinding|null} */
  let limit_policy = null;
  /** @type {(() => void)|null} */
  let unsubscribe_limit_policy = null;
  // Runners whose ★ write is in flight; their stars wait for the answer.
  /** @type {Set<string>} */
  const default_saving = new Set();
  // Provider key of the open card section. One provider at a time: each header
  // group is its own toggle, so the card shows only that provider's accounts.
  /** @type {string | null} */
  let open_provider = null;
  /** @type {string|null} */
  let claude_relogin_target = null;
  // provider key -> the account number currently switching. Keyed per provider
  // because the server allows one concurrent switch per provider, not one
  // globally, so a Codex switch must not be swallowed while Claude switches.
  /** @type {Map<string, number>} */
  const switching_rows = new Map();
  // provider key -> how many switches have started; a ★ save that answers
  // after a newer switch leaves that switch alone.
  /** @type {Map<string, number>} */
  const switch_starts = new Map();
  /** @type {ReturnType<typeof setInterval> | null} */
  let interval_id = null;
  /** @type {Map<string, ProviderSnapshot>} */
  const provider_snapshots = new Map();
  /** @type {Map<string, RowMessage>} */
  const row_messages = new Map();
  // provider key -> a notice that belongs to no row: an add that failed or
  // added a row without a number, a removal, a list that moved under a click.
  /** @type {Map<string, RowMessage>} */
  const section_messages = new Map();
  // provider key -> its login panel (UI-xm29 §4.5). The server runs one login
  // per provider and the card shows one provider, so the card holds at most
  // one panel. Kept outside the render so the usage poll's re-render keeps the
  // typed code and the session's last status.
  /** @type {Map<string, LoginPanel>} */
  const login_panels = new Map();
  // `<provider>:<login_id>` the status poll follows, and its timer.
  /** @type {string | null} */
  let login_poll_target = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let login_poll_timer = null;
  let login_poll_busy = false;
  // Providers whose [관리] is on, and the provider whose remove is in flight.
  /** @type {Set<string>} */
  const manage_providers = new Set();
  /** @type {Set<string>} */
  const removing_providers = new Set();
  // provider key -> how many times its [관리] went off (or the card closed);
  // a remove pre-check answers only the [관리] it was asked from.
  /** @type {Map<string, number>} */
  const manage_generations = new Map();
  // A poll started before an account switch can settle after the post-switch
  // refresh; only the newest refresh may write the snapshots.
  let refresh_generation = 0;
  /** @type {Map<string, string>} */
  const provider_status = new Map();
  /** @type {Set<string>} */
  const provider_settled = new Set();
  /** @type {Map<string, AbortController>} */
  const provider_requests = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const provider_retries = new Map();
  let departure_refresh_pending = false;
  /** @type {HTMLElement | null} */
  let layer_element = null;
  let sheet_open = false;
  const doc = mount_element.ownerDocument;
  /**
   * What the header last drew, as {@link headerSignature}; `''` once the empty
   * mount is drawn, so an empty poll does not draw it again; `null` before the
   * first draw.
   *
   * @type {string | null}
   */
  let drawn = null;
  /** A poll came due while the page was hidden. */
  let missed_poll = false;

  /** @returns {boolean} */
  function pageShown() {
    return doc.visibilityState !== 'hidden';
  }

  /** Hide the fail-quiet mount and discard its previous snapshot. */
  function hide() {
    if (drawn !== '') {
      render(html``, mount_element);
      drawn = '';
    }
    mount_element.hidden = true;
    removeLayer();
  }

  /** The body-level layer, created on first use. */
  function ensureLayer() {
    if (layer_element === null) {
      const doc = mount_element.ownerDocument;
      layer_element = doc.createElement('div');
      layer_element.id = LAYER_ID;
      layer_element.className = 'usage-meter__layer';
      doc.body.appendChild(layer_element);
    }
    return layer_element;
  }

  /** Clear and detach the body-level layer. */
  function removeLayer() {
    if (layer_element === null) {
      return;
    }
    render(html``, layer_element);
    layer_element.remove();
    layer_element = null;
  }

  /**
   * Open the card on one provider, attaching the document listeners that
   * close it. Switching from another provider keeps the listeners.
   *
   * @param {string} provider_key
   */
  function openCard(provider_key) {
    if (open_provider === provider_key) {
      return;
    }
    if (open_provider === null) {
      document.addEventListener('mousedown', onDocMousedown);
      document.addEventListener('keydown', onDocKeydown);
      window.addEventListener('resize', onWindowResize);
    }
    claude_relogin_target = null;
    open_provider = provider_key;
  }

  /**
   * Detach the document listeners and turn [관리] off, so delete controls
   * never wait on a closed card. A login panel stays: its poll stops with the
   * render and resumes when the card opens on that provider again. Callers
   * re-render.
   */
  function closeCard() {
    if (open_provider === null) {
      return;
    }
    for (const provider_key of [...manage_providers]) {
      endManage(provider_key);
    }
    if (sheet_open) {
      focusToggle();
      sheet_open = false;
    }
    open_provider = null;
    claude_relogin_target = null;
    document.removeEventListener('mousedown', onDocMousedown);
    document.removeEventListener('keydown', onDocKeydown);
    window.removeEventListener('resize', onWindowResize);
  }

  /**
   * Close on an outside mousedown. Anything inside the mount (the meter) or
   * the layer (the card, its buttons) keeps the card open; the scrim closes it
   * explicitly.
   *
   * @param {MouseEvent} ev
   */
  function onDocMousedown(ev) {
    const target = /** @type {Node | null} */ (ev.target);
    if (
      target &&
      (mount_element.contains(target) ||
        (layer_element !== null && layer_element.contains(target)))
    ) {
      return;
    }
    closeCard();
    renderProviders();
  }

  /** The desktop popover anchors to the header group; re-anchor on resize. */
  function onWindowResize() {
    renderProviders();
  }

  /**
   * @param {KeyboardEvent} ev
   */
  function onDocKeydown(ev) {
    if (ev.key === 'Escape') {
      closeCard();
      renderProviders();
    }
  }

  /**
   * Toggle the card from one provider's header group: the same provider
   * closes it, another provider switches the section without closing.
   *
   * @param {string} provider_key
   */
  function onToggleClick(provider_key) {
    if (open_provider === provider_key) {
      closeCard();
    } else {
      openCard(provider_key);
    }
    renderProviders();
  }

  /** Return without scrolling the document to the sticky header. */
  function focusToggle() {
    const toggle = /** @type {HTMLButtonElement|null} */ (
      mount_element.querySelector('.usage-meter__toggle[aria-expanded="true"]')
    );
    toggle?.focus({ preventScroll: true });
  }

  /**
   * Keep the scrim's mousedown from undoing focus restoration.
   *
   * @param {MouseEvent} event
   */
  function dismissSheet(event) {
    event.preventDefault();
    closeCard();
    renderProviders();
  }

  /**
   * Switch the active account of one provider. Failures stay on the row: no
   * global toast, and the usage cache is left to the server.
   *
   * @param {ProviderDescriptor} provider
   * @param {number} account_number
   * @param {boolean} [confirm]
   */
  async function switchAccount(provider, account_number, confirm = false) {
    if (switching_rows.has(provider.key)) {
      return;
    }
    const row_key = rowKey(provider.key, account_number);
    // agy names its slot by number and key so a reordered list cannot move
    // the switch onto another slot.
    const slot_key =
      provider.key === 'agy'
        ? (accountsOf(provider.key).find(
            (account) => account.number === account_number
          )?.key ?? null)
        : null;
    const target_email =
      provider.key === 'agy'
        ? accountsOf(provider.key)
            .find((account) => account.number === account_number)
            ?.email.toLowerCase()
        : undefined;
    switching_rows.set(provider.key, account_number);
    switch_starts.set(provider.key, (switch_starts.get(provider.key) ?? 0) + 1);
    row_messages.delete(row_key);
    renderProviders();

    /** @type {any} */
    let body = null;
    try {
      const response = await fetch(provider.switch_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          number: account_number,
          ...(slot_key !== null ? { key: slot_key } : {}),
          ...(confirm ? { confirm: true } : {})
        })
      });
      body = await response.json();
    } catch {
      body = null;
    }
    if (destroyed) {
      return;
    }
    if (
      !['agy', 'claude'].includes(provider.key) ||
      !body ||
      body.ok !== true
    ) {
      switching_rows.delete(provider.key);
    }

    if (body && body.ok === false && body.error === 'account_in_use') {
      const in_use = Array.isArray(body.in_use)
        ? body.in_use.filter(
            (/** @type {unknown} */ id) => typeof id === 'string'
          )
        : [];
      // The confirm stands for the account at this number now; a refresh
      // that moves another account here drops it (dropStaleConfirms).
      const switch_row = accountsOf(provider.key).find(
        (account) => account.number === account_number
      );
      row_messages.set(row_key, {
        kind: 'confirm',
        key: switch_row ? switch_row.key : null,
        text: `실행 중인 워커가 이 계정을 사용 중입니다${in_use.length > 0 ? ` (${in_use.join(', ')})` : ''}. 전환하면 토큰 갱신 충돌로 워커의 로그인이 풀릴 수 있습니다.`
      });
      renderProviders();
      return;
    }

    if (!body || body.ok !== true) {
      const error_text =
        body && typeof body.error === 'string' && body.error.length > 0
          ? body.error
          : 'network_error';
      const unverified =
        provider.key === 'agy' && error_text === 'switch_unverified';
      (unverified ? section_messages : row_messages).set(
        unverified ? provider.key : row_key,
        {
          kind: 'error',
          text: unverified
            ? '전환을 확인하지 못했습니다. 현재 활성 계정을 다시 확인하세요'
            : provider.key === 'agy' && error_text === 'restore_pending'
              ? `전환 실패 — ${AGY_RESTORE_PENDING_TEXT}`
              : `전환 실패 — ${error_text}`
        }
      );
      renderProviders();
      if (unverified) {
        await refreshAgyList(provider);
      }
      return;
    }

    if (provider.key === 'agy') {
      const snapshot = await refreshAgyList(provider);
      if (destroyed) {
        return;
      }
      switching_rows.delete(provider.key);
      const active =
        snapshot?.accounts.filter((account) => account.active) ?? [];
      if (
        body.active !== slot_key ||
        typeof body.account !== 'string' ||
        body.account.toLowerCase() !== target_email ||
        snapshot?.active_state !== 'saved' ||
        active.length !== 1 ||
        active[0].key !== slot_key ||
        active[0].email.toLowerCase() !== target_email
      ) {
        section_messages.set(provider.key, {
          kind: 'warn',
          text: '전환을 확인하지 못했습니다. 현재 활성 계정을 다시 확인하세요'
        });
      } else {
        section_messages.delete(provider.key);
        void refreshProvider(provider, refresh_generation, 0);
      }
      renderProviders();
      return;
    }

    const warnings = Array.isArray(body.warnings)
      ? body.warnings.filter(
          (/** @type {unknown} */ warning) =>
            typeof warning === 'string' && warning.length > 0
        )
      : [];
    if (warnings.length > 0) {
      row_messages.set(row_key, { kind: 'warn', text: warnings.join(' · ') });
    }
    renderProviders();
    await refresh();
    if (provider.key === 'claude') {
      switching_rows.delete(provider.key);
      if (!destroyed) {
        renderProviders();
      }
    }
  }

  /**
   * The bound settings snapshot, or null while none is known.
   *
   * @returns {LimitPolicySettingsState|null}
   */
  function limitPolicyState() {
    const state = limit_policy?.store.get() ?? null;
    return isLimitPolicySnapshot(state) ? state : null;
  }

  /**
   * One runner's settings entry, or null.
   *
   * @param {string} provider_key
   */
  function limitEntryOf(provider_key) {
    const state = limitPolicyState();
    if (
      !state ||
      (provider_key !== 'claude' &&
        provider_key !== 'codex' &&
        provider_key !== 'agy')
    ) {
      return null;
    }
    return state.runners[provider_key] ?? null;
  }

  /**
   * Adopt a snapshot a write answered with, so a refused ★ redraws from the
   * latest values.
   *
   * @param {unknown} next
   */
  function adoptLimitPolicy(next) {
    if (limit_policy && isLimitPolicySnapshot(next)) {
      limit_policy.store.set?.(limitPolicyStateOf(next));
    }
  }

  /**
   * @param {string} message
   */
  function limitPolicyToast(message) {
    const toast =
      limit_policy?.toast ||
      ((/** @type {string} */ text) => showToast(text, 'error', 4000));
    toast(message, 'error');
  }

  /**
   * Make one account a runner's default account, or clear the default
   * (`next: null`), through the settings channel's revision CAS. A conflict
   * is not re-sent: the click was computed from a snapshot someone else
   * moved, so the meter adopts the latest snapshot, says so and redraws.
   *
   * @param {string} provider_key
   * @param {string|null} next
   * @returns {Promise<boolean>} Whether the write was saved; false when it was refused, failed or never sent.
   */
  async function setDefaultAccount(provider_key, next) {
    const binding = limit_policy;
    const state = limitPolicyState();
    if (!binding || !state || default_saving.has(provider_key)) {
      return false;
    }
    default_saving.add(provider_key);
    renderProviders();
    try {
      const res = await binding.transport('limit-policy-settings-set', {
        expected_revision: state.revision,
        runners: { [provider_key]: { default_account: next } }
      });
      adoptLimitPolicy(res?.snapshot);
      if (res?.ok === false) {
        limitPolicyToast(
          res.code === 'conflict'
            ? 'default 계정 저장 실패: 다른 곳에서 먼저 바꿨습니다 — 최신 값으로 다시 그렸습니다'
            : `default 계정 저장 실패: ${res.message ?? res.code}`
        );
        return false;
      }
      return true;
    } catch (err) {
      adoptLimitPolicy(/** @type {any} */ (err)?.details?.snapshot);
      limitPolicyToast(`default 계정 저장 실패: ${errorText(err)}`);
      return false;
    } finally {
      default_saving.delete(provider_key);
      if (!destroyed) {
        renderProviders();
      }
    }
  }

  /**
   * A ★ click saves the default. Only Claude and Codex also switch to
   * that account through the same path as its [전환] button, so the in-use
   * confirm and the row messages apply. Clearing the default, a refused or
   * failed save, and an account that is already active switch nothing; nor
   * does a save that answers after a switch started while it was in flight,
   * since that switch was the user's newer choice.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount} account - The clicked row.
   * @param {string|null} next - The policy key to save or null to clear.
   */
  async function onDefaultStarClick(provider, account, next) {
    const switches_before = switch_starts.get(provider.key) ?? 0;
    const saved = await setDefaultAccount(provider.key, next);
    if (
      !saved ||
      provider.key === 'agy' ||
      next === null ||
      account.active ||
      destroyed
    ) {
      return;
    }
    if ((switch_starts.get(provider.key) ?? 0) !== switches_before) {
      return;
    }
    const target = accountsOf(provider.key).find(
      (row) => row.key === next && row.number === account.number
    );
    if (target === undefined || target.active) {
      return;
    }
    await switchAccount(provider, target.number);
  }

  /**
   * The ★ of one account row, or nothing without a settings snapshot.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount} account
   * @param {string} name - The row's display name.
   */
  function defaultStarTemplate(provider, account, name) {
    const entry = limitEntryOf(provider.key);
    const key = policyKey(provider.key, account);
    if (!entry || key === null) {
      return '';
    }
    const is_default = entry.default_account === key;
    const label = is_default
      ? `default 계정 비우기 — ${name}`
      : `default 계정으로 — ${name}`;
    return html`<button
      type="button"
      class=${`op-btn op-btn--ghost op-btn--icon usage-meter__default${
        is_default ? ' is-active' : ''
      }`}
      aria-pressed=${String(is_default)}
      aria-label=${label}
      title=${label}
      data-default-account=${key}
      ?disabled=${default_saving.has(provider.key)}
      @click=${() =>
        void onDefaultStarClick(provider, account, is_default ? null : key)}
    >
      ${is_default ? '★' : '☆'}
    </button>`;
  }

  /**
   * The section's head line: `자동 전환 켬/끔 · default <이름>`.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount[]} accounts
   */
  function policyLineTemplate(provider, accounts) {
    const entry = limitEntryOf(provider.key);
    if (!entry) {
      return '';
    }
    const default_row = accounts.find(
      (account) => policyKey(provider.key, account) === entry.default_account
    );
    const parts = [
      `자동 전환 ${entry.auto_switch === true ? '켬' : '끔'}`,
      typeof entry.default_account !== 'string' || entry.default_account === ''
        ? 'default 비움'
        : `default ${accountDisplayName(accounts, default_row?.key, entry.default_account)}`
    ];
    return html`<p
      class="usage-meter__policy"
      data-limit-policy-line=${provider.key}
    >
      ${parts.join(' · ')}
    </p>`;
  }

  /**
   * Bind the active-login settings: their store, the transport a ★ writes
   * through and the toast a refused write raises. A departure record change
   * also re-reads the account lists.
   *
   * @param {LimitPolicyBinding} binding
   */
  function bindLimitPolicy(binding) {
    unsubscribe_limit_policy?.();
    limit_policy = binding;
    let departure_signature = JSON.stringify(departuresOf(limitPolicyState()));
    unsubscribe_limit_policy =
      binding.store.subscribe?.(() => {
        if (destroyed) {
          return;
        }
        const signature = JSON.stringify(departuresOf(limitPolicyState()));
        if (signature !== departure_signature) {
          departure_signature = signature;
          departure_refresh_pending = true;
          void refresh();
        }
        renderProviders();
      }) ?? null;
    if (!destroyed) {
      renderProviders();
    }
  }

  /**
   * Dismiss the row confirmation without issuing a switch request.
   *
   * @param {string} provider_key
   * @param {number} account_number
   */
  function cancelSwitch(provider_key, account_number) {
    row_messages.delete(rowKey(provider_key, account_number));
    renderProviders();
  }

  /**
   * @param {string} provider_key
   * @returns {ProviderDescriptor}
   */
  function providerOf(provider_key) {
    return /** @type {ProviderDescriptor} */ (
      PROVIDERS.find((provider) => provider.key === provider_key)
    );
  }

  /**
   * The provider's current account rows, or none.
   *
   * @param {string} provider_key
   * @returns {UsageAccount[]}
   */
  function accountsOf(provider_key) {
    return provider_snapshots.get(provider_key)?.accounts ?? [];
  }

  /**
   * Drop the remove confirm lines of one provider.
   *
   * @param {string} provider_key
   */
  function clearRemoveConfirms(provider_key) {
    for (const [key, message] of row_messages) {
      if (
        message.kind === 'remove_confirm' &&
        key.startsWith(`${provider_key}:`)
      ) {
        row_messages.delete(key);
      }
    }
  }

  /**
   * Drop every remove or switch confirm that no longer stands: the row at its
   * number no longer holds the account it was opened for (a refresh moved the
   * list), or — for a remove confirm — its provider's [관리] is off, so a
   * confirm never lands on another account. Runs before each draw, which also
   * catches a pre-check answer that arrived after the list moved.
   */
  function dropStaleConfirms() {
    for (const provider of PROVIDERS) {
      const managing = manage_providers.has(provider.key);
      const accounts = accountsOf(provider.key);
      for (const [key, message] of row_messages) {
        if (!key.startsWith(`${provider.key}:`)) {
          continue;
        }
        if (message.kind === 'remove_confirm') {
          const target = message.target;
          const row = accounts.find(
            (account) => account.number === target.number
          );
          if (!managing || row === undefined || row.key !== target.key) {
            row_messages.delete(key);
          }
          continue;
        }
        if (message.kind === 'confirm' && message.key !== null) {
          const number = Number(key.slice(provider.key.length + 1));
          const row = accounts.find((account) => account.number === number);
          if (row === undefined || row.key !== message.key) {
            row_messages.delete(key);
          }
        }
      }
    }
  }

  /**
   * Put a notice on the row of `account_number` when the list still has it,
   * else on the section.
   *
   * @param {string} provider_key
   * @param {number | null} account_number
   * @param {RowMessage} message
   */
  function setNotice(provider_key, account_number, message) {
    const has_row =
      account_number !== null &&
      accountsOf(provider_key).some(
        (account) => account.number === account_number
      );
    if (has_row) {
      row_messages.set(
        rowKey(provider_key, /** @type {number} */ (account_number)),
        message
      );
    } else {
      section_messages.set(provider_key, message);
    }
  }

  /**
   * Run the status poll exactly while a login panel with a session is shown:
   * the card is open on the panel's provider and the meter is alive. Every
   * render ends here, so closing the card, switching its provider or ending
   * the session stops the poll; reopening resumes it.
   */
  function syncLoginPoll() {
    const panel = openLoginPanel();
    const target =
      !destroyed && panel !== null && panel.login_id !== null
        ? `${panel.provider}:${panel.login_id}`
        : null;
    if (target === login_poll_target) {
      return;
    }
    if (login_poll_timer !== null) {
      clearInterval(login_poll_timer);
      login_poll_timer = null;
    }
    login_poll_target = target;
    if (target !== null) {
      login_poll_timer = setInterval(() => void pollLogin(), LOGIN_POLL_MS);
      void pollLogin();
    }
  }

  /**
   * Whether `panel` is still the open login panel of session `login_id`.
   *
   * @param {LoginPanel} panel
   * @param {string} login_id
   */
  function isCurrentPanel(panel, login_id) {
    return (
      !destroyed &&
      login_panels.get(panel.provider) === panel &&
      panel.login_id === login_id
    );
  }

  /**
   * The login panel of the provider the card shows, or null.
   *
   * @returns {LoginPanel | null}
   */
  function openLoginPanel() {
    return open_provider === null
      ? null
      : (login_panels.get(open_provider) ?? null);
  }

  /** @param {LoginPanel} panel */
  function isPreparationPanel(panel) {
    return (
      panel.provider === 'agy' &&
      (panel.preparation !== null ||
        panel.options.prepare === true ||
        panel.options.email !== undefined)
    );
  }

  /** @param {LoginPanel} panel - @param {ApprovalRequest['action']} action */
  function hidePreparationApproval(panel, action) {
    /** @type {ApprovalRequest} */
    const request = {
      id: panel.preparation?.authorization_id ?? null,
      action,
      outcome: 'sending'
    };
    panel.approval_request = request;
    panel.url = null;
    panel.code = '';
    panel.needs_code = false;
    const input = /** @type {HTMLInputElement|null|undefined} */ (
      layer_element?.querySelector(
        '[data-login-provider="agy"] .usage-meter__login-input'
      )
    );
    if (input) {
      input.value = '';
    }
    return request;
  }

  /**
   * Adopt one status snapshot into the panel, or end the panel on a final
   * state.
   *
   * @param {LoginPanel} panel
   * @param {any} status
   * @param {ApprovalRequest|null} polled_request
   */
  async function adoptLoginStatus(panel, status, polled_request) {
    const preparation =
      panel.provider === 'agy' &&
      status.preparation &&
      Number.isSafeInteger(status.preparation.revision)
        ? /** @type {Preparation} */ (status.preparation)
        : null;
    const request = panel.approval_request;
    // A poll started before the POST settled cannot confirm the active approval.
    const can_show_approval =
      request === null ||
      (request === polled_request &&
        status.state === 'awaiting_user' &&
        status.needs_code === true &&
        typeof status.url === 'string' &&
        preparation?.authorization_id != null &&
        (request.outcome === 'unconfirmed' ||
          (request.outcome === 'sent' &&
            request.action === 'code' &&
            request.id !== preparation.authorization_id)));
    if (preparation) {
      const previous = panel.preparation;
      const prior_phase = panel.preparation_phase;
      const phase =
        typeof status.preparation_phase === 'string'
          ? status.preparation_phase
          : null;
      const seconds = Number.isFinite(status.preparation_elapsed_seconds)
        ? status.preparation_elapsed_seconds
        : 0;
      if (previous && preparation.revision <= previous.revision) {
        if (
          preparation.revision === previous.revision &&
          request &&
          can_show_approval &&
          previous.authorization_id === preparation.authorization_id
        ) {
          panel.approval_request = null;
          panel.state = 'awaiting_user';
          panel.url = status.url;
          panel.needs_code = true;
          renderProviders();
          return;
        }
        if (
          preparation.revision === previous.revision &&
          phase === prior_phase &&
          panel.preparation_elapsed_seconds < 10 &&
          seconds >= 10
        ) {
          panel.preparation_elapsed_seconds = seconds;
          renderProviders();
        }
        return;
      }
      panel.preparation_phase = phase;
      panel.preparation_elapsed_seconds = seconds;
      if (previous?.authorization_id !== preparation.authorization_id) {
        panel.code = '';
        panel.error_text = null;
      }
      panel.preparation = preparation;
      if (can_show_approval) {
        panel.approval_request = null;
      }
      panel.preparation_error =
        typeof status.error === 'string'
          ? (LOGIN_FAILURE_TEXT[status.error] ??
            LOGIN_FAILURE_TEXT.provision_response_invalid)
          : null;
      const changed_phase =
        phase !== prior_phase &&
        (prior_phase === 'restoring' ||
          phase === 'restoring' ||
          (phase !== null && preparation.stage === 'shared'));
      const failed_or_cancelled =
        status.state !== 'done' &&
        LOGIN_END_STATES.includes(status.state) &&
        (panel.state !== status.state ||
          (previous?.running && !preparation.running));
      if ((changed_phase && status.state !== 'done') || failed_or_cancelled) {
        void refreshAgyList(providerOf('agy'));
      }
    } else if (isPreparationPanel(panel)) {
      losePreparationSession(
        panel,
        LOGIN_FAILURE_TEXT.provision_response_invalid
      );
      return;
    }
    if (status.mode === 'relogin' || status.mode === 'add') {
      panel.mode = status.mode;
    }
    // The session names its account; a 409 jump from a row's [재로그인]
    // into a running add must not keep the clicked row's number.
    panel.number = Number.isInteger(status.number) ? status.number : null;
    const phase = status.phase === 'session' ? 'session' : 'account';
    if (panel.phase !== phase) {
      panel.code = '';
      panel.error_text = null;
    }
    panel.phase = phase;
    if (typeof status.state === 'string') {
      panel.state = status.state;
    }
    panel.url =
      can_show_approval && typeof status.url === 'string' ? status.url : null;
    panel.user_code =
      typeof status.user_code === 'string' ? status.user_code : null;
    panel.needs_code = can_show_approval && status.needs_code === true;
    if (
      preparation &&
      (panel.state !== 'done' ||
        preparation.isolated !== 'ready' ||
        preparation.shared !== 'ready' ||
        preparation.stage !== null ||
        panel.preparation_phase !== null ||
        preparation.running ||
        preparation.action !== null ||
        status.result?.key !== preparation.slot ||
        status.result?.email !== preparation.email)
    ) {
      if (panel.state === 'done') {
        panel.state = 'failed';
        panel.preparation_error = LOGIN_FAILURE_TEXT.provision_response_invalid;
        panel.preparation = { ...preparation, action: 'retry' };
      }
      if (LOGIN_END_STATES.includes(panel.state)) {
        panel.code = '';
        panel.url = null;
      }
      renderProviders();
      return;
    }
    if (LOGIN_END_STATES.includes(panel.state)) {
      await finishLogin(panel, status);
      return;
    }
    renderProviders();
  }

  /** Read the followed session's status once. */
  async function pollLogin() {
    const panel = openLoginPanel();
    if (login_poll_busy || panel === null || panel.login_id === null) {
      return;
    }
    const login_id = panel.login_id;
    const polled_request = panel.approval_request;
    login_poll_busy = true;
    /** @type {any} */
    let body = null;
    try {
      const response = await fetch(
        `/api/account-login/${encodeURIComponent(login_id)}`
      );
      body = await response.json();
    } catch {
      body = null;
    } finally {
      login_poll_busy = false;
    }
    if (!isCurrentPanel(panel, login_id) || !body) {
      return;
    }
    if (body.ok === true) {
      await adoptLoginStatus(panel, body, polled_request);
      return;
    }
    if (body.error === 'login_not_found') {
      if (isPreparationPanel(panel)) {
        losePreparationSession(
          panel,
          '연결이 끊겼습니다. 계정 준비 상태를 다시 확인하세요'
        );
        return;
      }
      await finishLogin(panel, { state: 'failed', error: 'login_not_found' });
    }
  }

  /**
   * @param {LoginPanel} panel
   * @param {string} message
   */
  function losePreparationSession(panel, message) {
    panel.login_id = null;
    panel.state = 'failed';
    panel.url = null;
    panel.code = '';
    panel.needs_code = false;
    panel.preparation_error = message;
    panel.preparation_phase = null;
    panel.preparation_elapsed_seconds = 0;
    panel.approval_request = null;
    if (panel.preparation) {
      panel.preparation = {
        ...panel.preparation,
        action: 'retry',
        running: false,
        authorization_id: null
      };
    }
    renderProviders();
  }

  /**
   * Close the panel and leave the result where the account is: the row for a
   * relogin or a known number, else the section. A success re-reads usage
   * first so a new row exists and the name comes from the fresh list.
   * Idempotent: only the panel still open ends.
   *
   * @param {LoginPanel} panel
   * @param {any} status
   */
  async function finishLogin(panel, status) {
    if (login_panels.get(panel.provider) !== panel) {
      return;
    }
    login_panels.delete(panel.provider);
    const provider = providerOf(panel.provider);
    if (status.state === 'done' || status.result?.outcome === 'added') {
      renderProviders();
      await refresh();
      if (destroyed) {
        return;
      }
      const result = status.result ?? {};
      const number = Number.isInteger(result.number)
        ? result.number
        : panel.number;
      const fallback =
        typeof result.email === 'string' && result.email.length > 0
          ? result.email
          : typeof result.key === 'string'
            ? result.key
            : '';
      const name = accountDisplayName(
        accountsOf(provider.key),
        typeof result.key === 'string' ? result.key : null,
        fallback
      );
      setNotice(provider.key, number, loginEndMessage(provider, status, name));
      renderProviders();
      return;
    }
    setNotice(
      provider.key,
      panel.mode === 'relogin' ? panel.number : null,
      loginEndMessage(provider, status, '')
    );
    renderProviders();
  }

  /**
   * Start a login session: a relogin of one row or a new account. A session
   * already running for the provider (409 `login_in_flight`) opens that
   * session's panel instead; its first status names its mode and account.
   *
   * @param {ProviderDescriptor} provider
   * @param {'relogin' | 'add'} mode
   * @param {number | null} account_number
   * @param {LoginOptions} [options]
   */
  async function startLogin(provider, mode, account_number, options = {}) {
    if (login_panels.has(provider.key)) {
      return;
    }
    /** @type {LoginPanel} */
    const panel = {
      provider: provider.key,
      mode,
      phase: 'account',
      number: account_number,
      login_id: null,
      state: 'starting',
      url: null,
      user_code: null,
      needs_code: false,
      code: '',
      busy: true,
      copied: false,
      error_text: null,
      options,
      preparation: null,
      preparation_error: null,
      preparation_phase: null,
      preparation_elapsed_seconds: 0,
      approval_request: null
    };
    login_panels.set(provider.key, panel);
    section_messages.delete(provider.key);
    if (account_number !== null) {
      row_messages.delete(rowKey(provider.key, account_number));
    }
    renderProviders();

    const body = await postJson('/api/account-login', {
      provider: provider.key,
      mode,
      ...(account_number === null ? {} : { number: account_number }),
      ...options
    });
    if (destroyed || login_panels.get(provider.key) !== panel) {
      return;
    }
    panel.busy = false;
    const login_id =
      body && typeof body.login_id === 'string' && body.login_id.length > 0
        ? body.login_id
        : null;
    if (
      login_id !== null &&
      (body.ok === true || body.error === 'login_in_flight')
    ) {
      panel.login_id = login_id;
      renderProviders();
      return;
    }
    if (isPreparationPanel(panel)) {
      losePreparationSession(
        panel,
        body?.error === 'account_not_found'
          ? '계정 목록의 자리 또는 이메일이 바뀌었습니다. 목록을 다시 확인하세요'
          : loginFailureText(provider, body)
      );
      return;
    }
    login_panels.delete(provider.key);
    setNotice(provider.key, mode === 'relogin' ? account_number : null, {
      kind: 'error',
      text: loginFailureText(provider, body)
    });
    renderProviders();
  }

  /**
   * Send the pasted Claude code of a panel once.
   *
   * @param {LoginPanel} panel
   */
  async function submitLoginCode(panel) {
    if (panel.login_id === null || panel.busy) {
      return;
    }
    const code = panel.code.trim();
    if (code.length === 0) {
      panel.error_text = '받은 코드를 붙여 넣으세요';
      renderProviders();
      return;
    }
    const login_id = panel.login_id;
    const authorization_id = panel.preparation?.authorization_id;
    const revision = panel.preparation?.revision;
    panel.busy = true;
    panel.error_text = null;
    const approval_request = authorization_id
      ? hidePreparationApproval(panel, 'code')
      : null;
    renderProviders();
    const body = await postJson(
      `/api/account-login/${encodeURIComponent(login_id)}/code`,
      { code, ...(authorization_id ? { authorization_id } : {}) }
    );
    if (
      !isCurrentPanel(panel, login_id) ||
      (approval_request && panel.approval_request !== approval_request)
    ) {
      return;
    }
    panel.busy = false;
    if (approval_request) {
      panel.approval_request = {
        ...approval_request,
        outcome: body?.ok === true ? 'sent' : 'unconfirmed'
      };
    }
    if (authorization_id && panel.preparation?.revision !== revision) {
      renderProviders();
      void pollLogin();
      return;
    }
    if (body && body.ok === true) {
      panel.state = 'verifying';
      panel.needs_code = false;
      panel.code = '';
      if (authorization_id) {
        panel.url = null;
        panel.preparation_phase = 'verifying';
        panel.preparation_elapsed_seconds = 0;
      }
    } else {
      const error = errorCodeOf(body);
      panel.error_text =
        error === null
          ? '코드를 보내지 못함'
          : (CODE_ERROR_TEXT[error] ?? `코드를 보내지 못함 — ${error}`);
    }
    renderProviders();
    if (approval_request) {
      void pollLogin();
    }
  }

  /**
   * Cancel a panel's session; the server's answer ends the panel.
   *
   * @param {LoginPanel} panel
   * @param {boolean} [keepalive]
   */
  async function cancelLogin(panel, keepalive = false) {
    if (panel.login_id === null || (panel.busy && !keepalive)) {
      return;
    }
    const login_id = panel.login_id;
    const prepare = isPreparationPanel(panel);
    const revision = panel.preparation?.revision;
    panel.busy = true;
    panel.error_text = null;
    const approval_request = prepare
      ? hidePreparationApproval(panel, 'cancel')
      : null;
    renderProviders();
    const body = await postJson(
      `/api/account-login/${encodeURIComponent(login_id)}/cancel`,
      {},
      keepalive
    );
    if (
      !isCurrentPanel(panel, login_id) ||
      (approval_request && panel.approval_request !== approval_request)
    ) {
      return;
    }
    panel.busy = false;
    if (approval_request) {
      panel.approval_request = {
        ...approval_request,
        outcome: body?.ok === true ? 'sent' : 'unconfirmed'
      };
      if (panel.preparation?.revision === revision) {
        if (body?.ok === true) {
          panel.url = null;
          panel.needs_code = false;
          panel.state = 'verifying';
          panel.preparation_phase = 'restoring';
          panel.preparation_elapsed_seconds = 0;
        } else {
          panel.error_text =
            '취소 요청을 확인하지 못했습니다. 상태를 다시 확인합니다';
        }
      }
      renderProviders();
      void pollLogin();
      return;
    }
    if (body && body.ok === true) {
      await finishLogin(panel, {
        ...body,
        state: typeof body.state === 'string' ? body.state : 'cancelled',
        error: body.error
      });
      return;
    }
    if (body && body.error === 'login_not_found') {
      await finishLogin(panel, { state: 'failed', error: 'login_not_found' });
      return;
    }
    panel.error_text =
      body && body.error === 'login_finishing'
        ? '마무리 중이라 취소할 수 없음 — 결과를 기다립니다'
        : '취소하지 못함';
    renderProviders();
  }

  /**
   * @param {LoginPanel} panel
   * @param {'retry'|'isolated'|'shared'} action
   */
  async function continuePreparation(panel, action) {
    if (panel.busy) {
      return;
    }
    const login_id = panel.login_id;
    if (login_id === null) {
      const key = panel.preparation?.slot ?? panel.options.key;
      const email = (
        panel.preparation?.email ?? panel.options.email
      )?.toLowerCase();
      panel.busy = true;
      renderProviders();
      await refresh();
      if (destroyed || login_panels.get(panel.provider) !== panel) {
        return;
      }
      const row = accountsOf(panel.provider).find(
        (item) => item.key === key && item.email.toLowerCase() === email
      );
      if (panel.mode === 'relogin' && !row) {
        panel.busy = false;
        panel.preparation_error =
          '목록에서 같은 자리와 이메일을 찾지 못했습니다. 계정 목록을 확인하세요';
        renderProviders();
        return;
      }
      login_panels.delete(panel.provider);
      await startLogin(
        providerOf(panel.provider),
        panel.mode,
        row?.number ?? null,
        {
          ...panel.options,
          ...(email ? { email } : {}),
          ...(panel.mode === 'relogin' && row
            ? { key: row.key, prepare: true }
            : {})
        }
      );
      return;
    }
    panel.busy = true;
    panel.error_text = null;
    panel.approval_request = null;
    renderProviders();
    const body = await postJson('/api/account-login', {
      provider: panel.provider,
      login_id,
      revision: panel.preparation?.revision,
      action
    });
    if (isCurrentPanel(panel, login_id)) {
      panel.busy = false;
      if (!body || body.ok !== true) {
        panel.error_text = '현재 상태를 다시 확인하는 중입니다';
      }
      renderProviders();
      void pollLogin();
    }
  }

  /**
   * Copy the Codex device code; the label says whether it landed.
   *
   * @param {LoginPanel} panel
   */
  async function copyLoginCode(panel) {
    if (panel.user_code === null) {
      return;
    }
    const copied = await copyToClipboard(panel.user_code);
    if (destroyed || login_panels.get(panel.provider) !== panel) {
      return;
    }
    panel.copied = copied;
    renderProviders();
  }

  /**
   * Turn [관리] of one provider off: its confirm lines go, and a remove
   * pre-check still in flight no longer answers.
   *
   * @param {string} provider_key
   */
  function endManage(provider_key) {
    manage_providers.delete(provider_key);
    clearRemoveConfirms(provider_key);
    manage_generations.set(
      provider_key,
      (manage_generations.get(provider_key) ?? 0) + 1
    );
  }

  /**
   * Toggle [관리] of one provider. Turning it off drops its confirm lines.
   *
   * @param {string} provider_key
   */
  function toggleManage(provider_key) {
    if (manage_providers.has(provider_key)) {
      endManage(provider_key);
    } else {
      manage_providers.add(provider_key);
    }
    renderProviders();
  }

  /**
   * The account a row's [삭제] asks about, pinned by number AND key so its
   * confirm line can tell when the number moved to another account.
   *
   * @param {string} provider_key
   * @param {UsageAccount} account
   * @returns {RemoveTarget}
   */
  function removeTargetOf(provider_key, account) {
    return {
      number: account.number,
      key: account.key,
      name: accountDisplayName(
        accountsOf(provider_key),
        account.key,
        account.email
      )
    };
  }

  /**
   * Ask the server to remove one account. Without `confirm` the server never
   * deletes: it answers with a block, or the references the confirm line
   * shows (UI-xm29 §4.4-5). Only the confirm line's [삭제] sends `confirm`,
   * with the target its pre-check pinned. A pre-check answer that lands after
   * [관리] went off or the card closed is dropped.
   *
   * @param {ProviderDescriptor} provider
   * @param {RemoveTarget} target
   * @param {boolean} [confirm]
   */
  async function removeAccount(provider, target, confirm = false) {
    if (removing_providers.has(provider.key)) {
      return;
    }
    const row_key = rowKey(provider.key, target.number);
    const generation = manage_generations.get(provider.key) ?? 0;
    removing_providers.add(provider.key);
    row_messages.delete(row_key);
    section_messages.delete(provider.key);
    renderProviders();

    const body = await postJson(provider.remove_endpoint, {
      number: target.number,
      key: target.key,
      ...(confirm ? { confirm: true } : {})
    });
    if (destroyed) {
      return;
    }
    removing_providers.delete(provider.key);

    if (
      !confirm &&
      (!manage_providers.has(provider.key) ||
        (manage_generations.get(provider.key) ?? 0) !== generation)
    ) {
      renderProviders();
      return;
    }
    if (body && body.ok === true) {
      section_messages.set(provider.key, {
        kind: 'ok',
        text: `삭제됨 — ${target.name}`
      });
      renderProviders();
      await refresh();
      return;
    }
    if (body && body.error === 'confirm_required') {
      row_messages.set(row_key, {
        kind: 'remove_confirm',
        text: removeConfirmText(body.refs, body.unchecked_repos),
        target
      });
      renderProviders();
      return;
    }
    if (body && body.error === 'account_changed') {
      // The number may now name another account: say it on the section.
      section_messages.set(provider.key, {
        kind: 'error',
        text: removeRefusalText(body)
      });
      renderProviders();
      await refresh();
      return;
    }
    row_messages.set(row_key, {
      kind: 'error',
      text:
        provider.key === 'agy' && errorCodeOf(body) === 'restore_pending'
          ? `삭제 실패 — ${AGY_RESTORE_PENDING_TEXT}`
          : removeRefusalText(body)
    });
    renderProviders();
  }

  /**
   * One usage window of the collapsed header meter.
   *
   * @param {UsageWindow} window
   * @param {boolean} stale
   * @param {string} stale_note
   * @param {number} now_ms
   */
  function renderHeaderWindow(window, stale, stale_note, now_ms) {
    const pct = clampPct(window.pct);
    // The header names the reset clock only; the countdown lives in the card,
    // so a poll that reads the same usage leaves the header untouched.
    const reset_time = formatResetClock(window.resetsAt, now_ms);
    const title = `resets ${reset_time}${stale ? ` · ${stale_note}` : ''}`;
    return html`<span
      class="usage-meter__window ${colorClass(pct)}"
      style=${`--progress: ${pct}%`}
      title=${title}
    >
      <span class="usage-meter__label">${window.key}</span>
      <span class="usage-meter__track" aria-hidden="true">
        <span class="usage-meter__fill"></span>
      </span>
      <span class="usage-meter__pct">${pct}%</span>
    </span>`;
  }

  /**
   * One provider group of the collapsed header meter. With accounts[] the
   * group is the toggle for that provider's card section; without it the
   * group stays a static span.
   *
   * @param {ProviderDescriptor} provider
   * @param {ProviderSnapshot} snapshot
   * @param {number} now_ms
   */
  function renderGroup(provider, snapshot, now_ms) {
    const { stale, stale_note } = staleOf(snapshot, now_ms);
    const inactive_count = snapshot.accounts.filter(
      (account) => !account.active
    ).length;
    const group_class = `usage-meter__group${
      stale ? ' usage-meter__group--stale' : ''
    }`;
    const { shown, hidden } = splitHeaderWindows(
      snapshot.windows,
      provider.key
    );
    const group_title = snapshot.available ? hiddenWindowsTitle(hidden) : '';
    const content = html`<span class="usage-meter__provider"
        >${provider.label}</span
      >
      ${snapshot.available
        ? shown.map((window) =>
            renderHeaderWindow(window, stale, stale_note, now_ms)
          )
        : html`<span class="usage-meter__empty">사용량 없음</span>`}
      ${inactive_count > 0
        ? html`<span class="usage-meter__badge">+${inactive_count}</span>`
        : ''}`;
    if (!canOpenAccountCard(snapshot)) {
      return html`<span
        class=${group_class}
        title=${group_title || nothing}
        aria-label=${`${provider.label} usage`}
        >${content}</span
      >`;
    }
    const is_open = open_provider === provider.key;
    return html`<button
      type="button"
      class=${`op-btn usage-meter__toggle ${group_class}`}
      title=${group_title || nothing}
      aria-label=${`${provider.label} usage`}
      aria-expanded=${is_open ? 'true' : 'false'}
      aria-controls=${CARD_ID}
      @click=${() => onToggleClick(provider.key)}
    >
      ${content}
    </button>`;
  }

  /**
   * Every value the header draws from these entries, so an equal signature
   * means an equal header DOM.
   *
   * @param {{ provider: ProviderDescriptor, snapshot: ProviderSnapshot }[]} entries
   * @param {number} now_ms
   * @returns {string}
   */
  function headerSignature(entries, now_ms) {
    return JSON.stringify({
      open: open_provider,
      status: [...provider_status],
      groups: entries.map(({ provider, snapshot }) => {
        const { shown, hidden } = splitHeaderWindows(
          snapshot.windows,
          provider.key
        );
        return {
          key: provider.key,
          available: snapshot.available,
          ...staleOf(snapshot, now_ms),
          inactive: snapshot.accounts.filter((account) => !account.active)
            .length,
          toggle: canOpenAccountCard(snapshot),
          windows: shown.map((window) => [
            window.key,
            clampPct(window.pct),
            formatResetClock(window.resetsAt, now_ms)
          ]),
          hidden: hiddenWindowsTitle(hidden)
        };
      })
    });
  }

  /**
   * @param {{ provider: ProviderDescriptor, snapshot: ProviderSnapshot }[]} entries
   * @param {number} now_ms
   */
  function renderMeter(entries, now_ms) {
    return html`<span class="usage-meter" aria-label="Usage">
      ${PROVIDERS.map((provider) => {
        const entry = entries.find((row) => row.provider.key === provider.key);
        if (entry) {
          return renderGroup(provider, entry.snapshot, now_ms);
        }
        const status = provider_status.get(provider.key);
        return status
          ? html`<span
              class=${provider_settled.has(provider.key)
                ? 'ui-notice ui-notice--warn'
                : 'ui-notice'}
              role="status"
            >
              ${provider.label} · ${status}
            </span>`
          : '';
      })}
    </span>`;
  }

  /**
   * One usage window of a card row. The color modifier is shared with the
   * header because it only carries `--usage-meter-color`; the bar element
   * itself is a separate class so the 900px header rule cannot fold it. The
   * reset is spelled out here because the header only has room for it in a
   * tooltip, which touch devices cannot open.
   *
   * @param {UsageWindow} window
   * @param {number} now_ms
   */
  function renderAccountWindow(window, now_ms) {
    const pct = clampPct(window.pct);
    const reset_time = formatResetTime(window.resetsAt, now_ms);
    return html`<span
      class="usage-meter__account-window ${colorClass(pct)}"
      style=${`--progress: ${pct}%`}
    >
      <span class="usage-meter__account-key">${window.key}</span>
      <span class="usage-meter__account-track" aria-hidden="true">
        <span class="usage-meter__account-fill"></span>
      </span>
      <span class="usage-meter__account-pct">${pct}%</span>
      <span class="usage-meter__account-reset"
        >${reset_time.length > 0 ? `↻ ${reset_time}` : ''}</span
      >
    </span>`;
  }

  /**
   * The status line of a row without usage.
   *
   * @param {string} status
   */
  function statusText(status) {
    if (RELOGIN_STATUSES.includes(status)) {
      return '토큰 만료';
    }
    return '사용량 없음';
  }

  /**
   * @param {RowMessage['kind']} kind
   */
  function messageModifier(kind) {
    if (kind === 'confirm' || kind === 'remove_confirm') {
      return 'warn';
    }
    return kind;
  }

  /**
   * The row's [삭제] while [관리] is on, or the muted note on the active row.
   * Hidden while the row's remove confirm line is shown.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount} account
   * @param {RowMessage | undefined} message
   */
  function removeControlTemplate(provider, account, message) {
    if (!manage_providers.has(provider.key)) {
      return '';
    }
    if (account.active) {
      return html`<span class="usage-meter__remove-note"
        >활성 계정은 지울 수 없음</span
      >`;
    }
    if (message?.kind === 'remove_confirm') {
      return '';
    }
    return html`<button
      type="button"
      class="op-btn op-btn--danger usage-meter__remove"
      ?disabled=${removing_providers.has(provider.key)}
      @click=${() =>
        void removeAccount(provider, removeTargetOf(provider.key, account))}
    >
      삭제
    </button>`;
  }

  /**
   * The buttons a row message carries: the switch confirm or the remove
   * confirm.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount} account
   * @param {RowMessage} message
   * @param {boolean} provider_switching
   */
  function messageActionsTemplate(
    provider,
    account,
    message,
    provider_switching
  ) {
    if (message.kind === 'confirm') {
      return html`<button
          type="button"
          class="op-btn usage-meter__switch usage-meter__confirm"
          ?disabled=${provider_switching}
          @click=${() => void switchAccount(provider, account.number, true)}
        >
          그래도 전환
        </button>
        <button
          type="button"
          class="op-btn usage-meter__switch usage-meter__cancel"
          @click=${() => cancelSwitch(provider.key, account.number)}
        >
          취소
        </button>`;
    }
    if (message.kind === 'remove_confirm') {
      const target = message.target;
      return html`<span class="usage-meter__message-ops">
        <button
          type="button"
          class="op-btn op-btn--danger usage-meter__remove-confirm"
          ?disabled=${removing_providers.has(provider.key)}
          @click=${() => void removeAccount(provider, target, true)}
        >
          삭제
        </button>
        <button
          type="button"
          class="op-btn usage-meter__remove-cancel"
          @click=${() => cancelSwitch(provider.key, account.number)}
        >
          취소
        </button>
      </span>`;
    }
    return '';
  }

  /**
   * The row's [재로그인], opening the isolated relogin panel for its number.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount} account
   * @param {ClaudeReloginSteps} [steps]
   */
  function reloginButtonTemplate(provider, account, steps) {
    const guided =
      provider.key === 'claude' &&
      steps === 'session' &&
      account.key === claude_relogin_target;
    return html`<button
      type="button"
      class="op-btn op-btn--primary usage-meter__relogin"
      ?data-claude-relogin-target=${guided}
      ?disabled=${login_panels.has(provider.key)}
      @click=${() =>
        void startLogin(provider, 'relogin', account.number, {
          ...(steps === undefined ? {} : { steps }),
          ...(guided ? { key: account.key } : {}),
          ...(provider.key === 'agy'
            ? {
                key: account.key,
                ...(account.active ? { active: true } : {}),
                ...(account.alias !== null
                  ? { prepare: true, email: account.email }
                  : account.key === 'active' && account.active
                    ? { machine: true }
                    : {})
              }
            : {})
        })}
    >
      재로그인
    </button>`;
  }

  /**
   * One account row of the card.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount} account
   * @param {UsageAccount[]} accounts - The provider's whole list, which decides
   * whether the name needs the plan or number to stay unambiguous.
   * @param {number} now_ms
   * @param {ProviderSnapshot} snapshot - The provider's snapshot, whose
   * capabilities decide whether the row offers a switch.
   * @param {string} return_text
   */
  function renderAccount(
    provider,
    account,
    accounts,
    now_ms,
    snapshot,
    return_text
  ) {
    const is_ok = account.status === 'ok';
    const stale =
      typeof account.ageSeconds === 'number' &&
      account.ageSeconds > STALE_AGE_SECONDS;
    const message = row_messages.get(rowKey(provider.key, account.number));
    const switching_number = switching_rows.get(provider.key);
    const provider_switching = switching_number !== undefined;
    const row_switching = switching_number === account.number;
    const needs_relogin = RELOGIN_STATUSES.includes(account.status);
    const managing = manage_providers.has(provider.key);
    const agy = provider.key === 'agy';
    const ready_required = agy && account.isolated === false;
    const managed_relogin =
      managing && (!agy || canReloginAgy(snapshot, account));
    const remove = managing && canDo(snapshot, 'remove');
    const login_held = !agy && account.loginHeld;
    const status_relogin = !agy && !managed_relogin && !login_held;
    const expiry_notice = is_ok
      ? loginExpiryNotice(account.loginExpiresAt, now_ms)
      : null;
    /** @type {string[]} */
    const classes = ['usage-meter__account'];
    if (account.active) {
      classes.push('usage-meter__account--active');
    }
    if (!is_ok) {
      classes.push('usage-meter__account--unavailable');
    }
    if (stale) {
      classes.push('usage-meter__account--stale');
    }

    const name =
      agy && account.key === 'active' && account.alias === null
        ? account.email
        : accountDisplayName(accounts, account.key, account.email);
    return html`<div class=${classes.join(' ')}>
      <div class="usage-meter__account-head">
        ${defaultStarTemplate(provider, account, name)}
        <span class="usage-meter__account-label" title=${account.email}
          >${name}</span
        >
        ${account.plan === null
          ? provider.key === 'codex' && !account.lastPlan
            ? html`<span class="usage-meter__account-tag">미확인</span>`
            : ''
          : html`<span class="usage-meter__account-tag">${account.plan}</span>`}
        ${account.active
          ? html`<span
              class="usage-meter__account-tag usage-meter__account-tag--active"
              >${isolatedAgy(provider, snapshot)
                ? '머신 로그인'
                : 'active'}</span
            >`
          : ''}
        ${account.ageSeconds === null
          ? ''
          : html`<span class="usage-meter__account-age"
              >${formatAge(account.ageSeconds)}</span
            >`}
        ${account.active ||
        message?.kind === 'confirm' ||
        !canDo(snapshot, 'switch')
          ? ''
          : html`<button
              type="button"
              class="op-btn usage-meter__switch"
              ?disabled=${provider_switching}
              @click=${() => void switchAccount(provider, account.number)}
            >
              ${row_switching ? '전환 중…' : '전환'}
            </button>`}
      </div>
      ${provider.key === 'codex' && !account.plan && account.lastPlan
        ? html`<div class="usage-meter__last-plan">
            마지막 확인 · ${account.lastPlan.value} ·
            <time datetime=${account.lastPlan.observedAt}
              >${new Date(account.lastPlan.observedAt).toLocaleString(
                'ko-KR'
              )}</time
            >
          </div>`
        : ''}
      ${account.active && return_text
        ? html`<p
            class="usage-meter__account-message"
            data-active-return=${provider.key}
          >
            ${return_text}
          </p>`
        : ''}
      ${agy
        ? workerLines(account.worker, now_ms).map(
            (line) => html`<p class="usage-meter__account-message">${line}</p>`
          )
        : ''}
      ${managed_relogin || remove || ready_required
        ? html`<div class="usage-meter__account-ops">
            ${managed_relogin
              ? reloginButtonTemplate(
                  provider,
                  account,
                  provider.key === 'claude' ? 'both' : undefined
                )
              : ''}
            ${ready_required
              ? html`<span class="usage-meter__account-status"
                  >재로그인 필요</span
                >`
              : ''}
            ${remove ? removeControlTemplate(provider, account, message) : ''}
          </div>`
        : ''}
      ${login_held
        ? html`<div class="usage-meter__account-state">
            <span
              class="usage-meter__account-status usage-meter__account-status--login-held"
              >로그인 풀림</span
            >
            ${managed_relogin
              ? ''
              : reloginButtonTemplate(
                  provider,
                  account,
                  provider.key === 'claude' ? 'session' : undefined
                )}
          </div>`
        : ''}
      ${is_ok
        ? html`<div class="usage-meter__account-windows">
            ${account.windows.map((window) =>
              renderAccountWindow(window, now_ms)
            )}
          </div>`
        : html`<div class="usage-meter__account-state">
            <span class="usage-meter__account-status"
              >${statusText(account.status)}</span
            >
            ${needs_relogin && status_relogin
              ? reloginButtonTemplate(provider, account)
              : ''}
          </div>`}
      ${expiry_notice === null
        ? ''
        : html`<div
            class="usage-meter__account-state usage-meter__login-expiry"
          >
            <span class="usage-meter__account-status">${expiry_notice}</span>
            ${status_relogin ? reloginButtonTemplate(provider, account) : ''}
          </div>`}
      ${message === undefined
        ? ''
        : html`<div
            class="usage-meter__account-message usage-meter__account-message--${messageModifier(
              message.kind
            )}"
          >
            <span class="usage-meter__message-text">${message.text}</span>
            ${messageActionsTemplate(
              provider,
              account,
              message,
              provider_switching
            )}
          </div>`}
    </div>`;
  }

  /**
   * The open login panel of this provider (UI-xm29 §4.5), or nothing.
   *
   * @param {ProviderDescriptor} provider
   * @param {UsageAccount[]} accounts
   */
  function loginPanelTemplate(provider, accounts) {
    const panel = login_panels.get(provider.key);
    if (panel === undefined) {
      return '';
    }
    const preparation = panel.preparation;
    const preparing = isPreparationPanel(panel);
    const target_row =
      panel.mode === 'relogin'
        ? accounts.find((account) =>
            preparation
              ? account.key === preparation.slot
              : account.number === panel.number
          )
        : undefined;
    const title =
      panel.mode === 'add'
        ? panel.phase === 'session'
          ? `${provider.label} 계정 추가 · 2/2 세션 로그인`
          : `${provider.label} 계정 추가`
        : `재로그인 — ${
            target_row === undefined
              ? panel.number === null
                ? provider.label
                : `#${panel.number}`
              : panel.options.machine === true
                ? target_row.email
                : accountDisplayName(accounts, target_row.key, target_row.email)
          }${panel.phase === 'session' ? ' · 세션 로그인' : ''}`;
    const awaiting =
      panel.state === 'awaiting_user' &&
      panel.url !== null &&
      (!preparing || preparation?.authorization_id != null);
    const link = awaiting
      ? html`<a
          class="op-btn op-btn--primary usage-meter__login-link"
          href=${/** @type {string} */ (panel.url)}
          target="_blank"
          rel="noopener"
          title=${/** @type {string} */ (panel.url)}
          >로그인 링크 열기 ↗</a
        >`
      : '';
    /** @type {unknown} */
    let body = html`<p class="usage-meter__login-wait">
      ${panel.state === 'verifying' ? '확인하는 중…' : '로그인 준비 중…'}
    </p>`;
    if (awaiting && provider.key === 'codex') {
      body = html`<p class="usage-meter__login-hint">
          이 링크를 열어 로그인하고 코드를 입력하세요
        </p>
        <div class="usage-meter__login-row">${link}</div>
        ${panel.user_code === null
          ? ''
          : html`<div class="usage-meter__login-row">
              <code class="usage-meter__login-code">${panel.user_code}</code>
              <button
                type="button"
                class="op-btn usage-meter__login-copy"
                @click=${() => void copyLoginCode(panel)}
              >
                ${panel.copied ? '복사됨' : '복사'}
              </button>
            </div>`}
        <p class="usage-meter__login-wait">기다리는 중…</p>`;
    } else if (awaiting && panel.needs_code) {
      body = html`<p class="usage-meter__login-hint">
          이 링크를 열어 로그인한 뒤 받은 코드를 붙여 넣으세요
        </p>
        <div class="usage-meter__login-row">${link}</div>
        <div class="usage-meter__login-row">
          <input
            type="text"
            class="ui-input usage-meter__login-input"
            aria-label="받은 코드"
            autocomplete="off"
            spellcheck="false"
            .value=${live(panel.code)}
            ?disabled=${panel.busy}
            @input=${(/** @type {Event} */ ev) => {
              panel.code = /** @type {HTMLInputElement} */ (ev.target).value;
            }}
            @keydown=${(/** @type {KeyboardEvent} */ ev) => {
              if (ev.key === 'Enter') {
                ev.preventDefault();
                void submitLoginCode(panel);
              }
            }}
          />
          <button
            type="button"
            class="op-btn op-btn--primary usage-meter__login-submit"
            ?disabled=${panel.busy}
            @click=${() => void submitLoginCode(panel)}
          >
            확인
          </button>
        </div>`;
    } else if (awaiting) {
      body = html`<div class="usage-meter__login-row">${link}</div>
        <p class="usage-meter__login-wait">확인하는 중…</p>`;
    }
    const terminal = preparing && LOGIN_END_STATES.includes(panel.state);
    const action = preparation?.action ?? (terminal ? 'retry' : null);
    if (preparing && !awaiting) {
      const phase_text = {
        starting:
          panel.preparation_elapsed_seconds >= 10
            ? '로그인 링크 준비가 지연되고 있습니다. 기다리거나 취소할 수 있습니다'
            : '로그인 링크를 준비하는 중…',
        checking_copy: '저장된 공용 전환용 로그인을 확인하는 중…',
        verifying: '로그인한 계정을 확인하는 중…',
        restoring: '원래 공용 로그인을 복구하는 중…'
      };
      const current =
        action === 'choose'
          ? '다시 인증할 용도를 선택하세요'
          : panel.preparation_phase !== null &&
              Object.hasOwn(phase_text, panel.preparation_phase)
            ? phase_text[
                /** @type {keyof typeof phase_text} */ (panel.preparation_phase)
              ]
            : action === 'wait'
              ? '복구나 다른 계정 준비가 끝나면 상태를 다시 확인하세요'
              : terminal
                ? panel.state === 'cancelled'
                  ? '인증이 취소되었습니다'
                  : panel.state === 'expired'
                    ? '인증 시간이 지났습니다'
                    : '계정 준비를 마치지 못했습니다'
                : preparation?.stage === 'shared'
                  ? '공용 전환을 확인하는 중…'
                  : preparation?.stage === 'isolated' ||
                      preparation?.stage === 'verify'
                    ? '계정 지정 실행을 확인하는 중…'
                    : '계정 준비 상태를 확인하는 중…';
      body = html`<p class="usage-meter__login-wait">${current}</p>`;
    }
    return html`<div
      class="usage-meter__login"
      data-login-provider=${provider.key}
      data-login-state=${panel.state}
    >
      <p class="usage-meter__login-title">${title}</p>
      ${preparing
        ? html`<div class="usage-meter__login-row">
              <span data-preparation-purpose="isolated"
                >계정 지정 실행 · ${readinessLabel(preparation?.isolated)}</span
              >
              <span data-preparation-purpose="shared"
                >공용 전환 · ${readinessLabel(preparation?.shared)}</span
              >
            </div>
            ${awaiting
              ? html`<p class="usage-meter__login-hint">
                  ${preparation?.stage === 'shared'
                    ? '공용 전환은 Mac 열쇠고리에 따로 저장돼 Google 인증이 한 번 더 필요합니다'
                    : '계정 지정 실행용 Google 인증'}
                </p>`
              : ''}`
        : ''}
      ${body}
      ${panel.preparation_error === null
        ? ''
        : html`<div
            class="usage-meter__account-message usage-meter__account-message--error"
          >
            ${panel.preparation_error}
          </div>`}
      ${panel.error_text === null
        ? ''
        : html`<div
            class="usage-meter__account-message usage-meter__account-message--error"
          >
            ${panel.error_text}
          </div>`}
      <div class="usage-meter__login-row">
        ${action === 'choose'
          ? html`<button
                type="button"
                class="op-btn"
                ?disabled=${panel.busy}
                @click=${() => void continuePreparation(panel, 'isolated')}
              >
                계정 지정 실행 재인증
              </button>
              <button
                type="button"
                class="op-btn"
                ?disabled=${panel.busy}
                @click=${() => void continuePreparation(panel, 'shared')}
              >
                공용 전환 재인증
              </button>`
          : action === 'retry' || action === 'wait' || action === 'retry_shared'
            ? html`${action === 'retry_shared'
                  ? html`<button
                      type="button"
                      class="op-btn"
                      ?disabled=${panel.busy || preparation?.running === true}
                      @click=${() => void continuePreparation(panel, 'shared')}
                    >
                      공용 전환 재인증
                    </button>`
                  : ''}<button
                  type="button"
                  class="op-btn op-btn--primary usage-meter__login-retry"
                  ?disabled=${panel.busy ||
                  (panel.login_id !== null && preparation?.running === true)}
                  @click=${() => void continuePreparation(panel, 'retry')}
                >
                  다시 확인
                </button>`
            : ''}
        <button
          type="button"
          class="op-btn usage-meter__login-cancel"
          ?disabled=${(!terminal && panel.login_id === null) || panel.busy}
          @click=${() => {
            if (terminal) {
              login_panels.delete(provider.key);
              renderProviders();
            } else {
              void cancelLogin(panel);
            }
          }}
        >
          ${terminal ? '닫기' : '취소'}
        </button>
      </div>
    </div>`;
  }

  /** @param {string|undefined} status */
  function readinessLabel(status) {
    return status === 'ready'
      ? '준비됨'
      : status === 'needs_login'
        ? '로그인 필요'
        : '미확인';
  }

  /**
   * @param {string} runner
   * @param {ProviderSnapshot} snapshot
   * @param {UsageAccount|null} active
   */
  function activeReturnText(runner, snapshot, active) {
    if (
      (runner !== 'claude' && runner !== 'codex') ||
      departure_refresh_pending ||
      snapshot.held ||
      !active
    ) {
      return '';
    }
    const state = limitPolicyState();
    const entry = state?.runners[runner] ?? null;
    const default_key = entry?.default_account;
    const status = activeLoginReturnStatus(
      entry,
      departureStateOf(state, runner),
      active.key,
      default_key ? accountDisplayName(snapshot.accounts, default_key) : ''
    );
    return 'text' in status ? status.text : '';
  }

  let agy_email_open = false;

  /** @param {ProviderDescriptor} provider */
  function agyEmailForm(provider) {
    return html`<form
      class="usage-meter__login"
      aria-label="agy 계정 추가"
      @submit=${(/** @type {SubmitEvent} */ ev) => {
        ev.preventDefault();
        const email = new FormData(
          /** @type {HTMLFormElement} */ (ev.currentTarget)
        ).get('email');
        if (typeof email === 'string' && email.trim()) {
          agy_email_open = false;
          void startLogin(provider, 'add', null, { email: email.trim() });
        }
      }}
    >
      <div class="usage-meter__login-row">
        <label
          >이메일 <input type="email" name="email" class="ui-input" required
        /></label>
        <button type="submit" class="op-btn op-btn--primary">계속</button>
        <button
          type="button"
          class="op-btn"
          @click=${() => {
            agy_email_open = false;
            renderProviders();
          }}
        >
          취소
        </button>
      </div>
    </form>`;
  }

  /**
   * @param {ProviderDescriptor} provider
   * @param {ProviderSnapshot} snapshot
   * @param {number} now_ms
   */
  function renderSection(provider, snapshot, now_ms) {
    const active = snapshot.accounts.filter((account) => account.active);
    const active_count = active.length;
    const return_text = activeReturnText(
      provider.key,
      snapshot,
      active_count === 1 ? active[0] : null
    );
    const managing = manage_providers.has(provider.key);
    const section_message = section_messages.get(provider.key);
    const agy_active_text = {
      signed_out: '공용 로그인 · 로그아웃',
      pending: '공용 로그인 · 준비 또는 복구 중',
      unknown: '공용 로그인 · 활성 계정을 확인할 수 없음'
    };
    const active_text =
      snapshot.active_state &&
      Object.hasOwn(agy_active_text, snapshot.active_state)
        ? agy_active_text[
            /** @type {keyof typeof agy_active_text} */ (snapshot.active_state)
          ]
        : null;
    return html`<section class="usage-meter__section">
      <div class="usage-meter__section-head">
        <h2 class="usage-meter__section-title">
          ${provider.label} · 활성 ${active_count} / 전체
          ${snapshot.accounts.length}
        </h2>
        <div class="usage-meter__section-ops">
          ${canDo(snapshot, 'save') ||
          snapshot.capabilities?.isolated_login === true ||
          snapshot.capabilities?.provision === true
            ? html`<button
                type="button"
                class="op-btn usage-meter__add"
                ?disabled=${login_panels.has(provider.key)}
                @click=${() => {
                  if (provider.key === 'agy') {
                    agy_email_open = true;
                    renderProviders();
                  } else {
                    void startLogin(provider, 'add', null);
                  }
                }}
              >
                + 계정 추가
              </button>`
            : ''}
          ${canDo(snapshot, 'remove') ||
          (provider.key === 'agy' &&
            snapshot.accounts.some((account) =>
              canReloginAgy(snapshot, account)
            ))
            ? html`<button
                type="button"
                class=${`op-btn usage-meter__manage${managing ? ' is-active' : ''}`}
                aria-pressed=${String(managing)}
                @click=${() => toggleManage(provider.key)}
              >
                관리
              </button>`
            : ''}
        </div>
      </div>
      ${active_text
        ? html`<p class="usage-meter__account-message">
            ${active_text}
            <button
              type="button"
              class="op-btn"
              @click=${() => void refreshAgyList(provider)}
            >
              다시 확인
            </button>
          </p>`
        : ''}
      ${policyLineTemplate(provider, snapshot.accounts)}
      ${provider.key === 'agy' && agy_email_open ? agyEmailForm(provider) : ''}
      ${loginPanelTemplate(provider, snapshot.accounts)}
      ${section_message === undefined
        ? ''
        : html`<p
            class="usage-meter__account-message usage-meter__account-message--${messageModifier(
              section_message.kind
            )} usage-meter__section-message"
          >
            ${section_message.text}
          </p>`}
      ${repeat(
        orderAccounts(
          provider.key,
          snapshot.accounts,
          limitEntryOf(provider.key)
        ),
        // Keyed by account so a row never reuses another account's nodes: a
        // mobile browser that wraps the email text in a link leaves the old
        // email behind when lit only updates that text in place.
        (account) => `${provider.key}:${account.number}:${account.key}`,
        (account) =>
          renderAccount(
            provider,
            account,
            snapshot.accounts,
            now_ms,
            snapshot,
            return_text
          )
      )}
    </section>`;
  }

  /**
   * The card of the open provider only.
   *
   * @param {{ provider: ProviderDescriptor, snapshot: ProviderSnapshot }} entry
   * @param {number} now_ms
   */
  function renderCard(entry, now_ms) {
    const note = isolatedAgy(entry.provider, entry.snapshot)
      ? '전환은 머신 로그인만 바꿉니다. 저장소에서 계정을 지정한 Worker 실행은 그 계정에 고정됩니다.'
      : '전환은 새로 시작하는 세션부터 적용됩니다.';
    return html`<div
      class="usage-meter__card"
      id=${CARD_ID}
      role="dialog"
      aria-label=${`${entry.provider.label} 계정 사용량`}
    >
      <div class="usage-meter__sheet-head">
        <button
          type="button"
          class="op-btn usage-meter__sheet-close"
          aria-label="계정 창 닫기"
          @click=${dismissSheet}
        >
          닫기
        </button>
      </div>
      <div class="usage-meter__content">
        ${renderSection(entry.provider, entry.snapshot, now_ms)}
        <p class="usage-meter__note">${note}</p>
      </div>
    </div>`;
  }

  /**
   * Render every currently available provider, then start or stop the login
   * status poll to match what is shown.
   */
  function renderProviders() {
    drawProviders();
    syncLoginPoll();
  }

  /** Draw every currently available provider. */
  function drawProviders() {
    dropStaleConfirms();
    const now_ms = Date.now();
    /** @type {{ provider: ProviderDescriptor, snapshot: ProviderSnapshot }[]} */
    const entries = [];
    for (const provider of PROVIDERS) {
      const snapshot = provider_snapshots.get(provider.key);
      if (snapshot) {
        entries.push({ provider, snapshot: displaySnapshot(snapshot, now_ms) });
      }
    }
    if (entries.length === 0 && provider_status.size === 0) {
      closeCard();
      hide();
      return;
    }

    // The open provider must still have accounts to show; a poll that drops
    // them closes the card instead of rendering an empty section.
    const open_entry = entries.find(
      (entry) =>
        entry.provider.key === open_provider &&
        canOpenAccountCard(entry.snapshot)
    );
    if (!open_entry) {
      closeCard();
    }

    // Draw the header only when what it shows changed (UI-yu2o): an idle page
    // whose polls read the same usage renders nothing.
    const signature = headerSignature(entries, now_ms);
    if (signature !== drawn) {
      drawn = signature;
      render(renderMeter(entries, now_ms), mount_element);
    }
    mount_element.hidden = false;
    if (open_entry) {
      renderLayer(open_entry, now_ms);
    } else {
      removeLayer();
    }
  }

  /**
   * Render the scrim and card into the body-level layer. The desktop popover
   * is `position: fixed` there, so it takes the mount's viewport rect as its
   * anchor; the mobile sheet ignores the anchor and docks to the bottom.
   *
   * @param {{ provider: ProviderDescriptor, snapshot: ProviderSnapshot }} entry
   * @param {number} now_ms
   */
  function renderLayer(entry, now_ms) {
    const layer = ensureLayer();
    const rect = mount_element.getBoundingClientRect();
    const viewport_width =
      mount_element.ownerDocument.documentElement.clientWidth;
    layer.style.setProperty('--usage-meter-anchor-top', `${rect.bottom}px`);
    layer.style.setProperty(
      '--usage-meter-anchor-right',
      `${Math.max(0, viewport_width - rect.right)}px`
    );
    render(
      html`<div
          class="usage-meter__scrim"
          aria-hidden="true"
          @mousedown=${dismissSheet}
        ></div>
        ${renderCard(entry, now_ms)}`,
      layer
    );
    const mobile = window.matchMedia?.('(max-width: 640px)').matches === true;
    if (mobile !== sheet_open) {
      sheet_open = mobile;
      const close = /** @type {HTMLButtonElement} */ (
        layer.querySelector('.usage-meter__sheet-close')
      );
      if (mobile) {
        // A width change must not pull focus out of a field the user is in.
        if (!layer.contains(doc.activeElement)) {
          close.focus({ preventScroll: true });
        }
      } else if (
        doc.activeElement === close ||
        doc.activeElement === doc.body
      ) {
        focusToggle();
      }
    }
  }

  function cancelProviderWork() {
    for (const controller of provider_requests.values()) {
      controller.abort();
    }
    provider_requests.clear();
    for (const timer of provider_retries.values()) {
      clearTimeout(timer);
    }
    provider_retries.clear();
  }

  /**
   * Open the existing session-login control only after resolving the card's
   * stable account key on a newly read list.
   *
   * @param {string} account_key
   */
  async function focusClaudeRelogin(account_key) {
    const provider = PROVIDERS.find((entry) => entry.key === 'claude');
    if (!provider || destroyed) {
      return;
    }
    provider_requests.get(provider.key)?.abort();
    clearTimeout(provider_retries.get(provider.key));
    provider_retries.delete(provider.key);
    const snapshot = await refreshProvider(
      provider,
      refresh_generation,
      0,
      true
    );
    if (
      !snapshot ||
      destroyed ||
      snapshot !== provider_snapshots.get(provider.key)
    ) {
      return;
    }
    openCard(provider.key);
    endManage(provider.key);
    const accounts = snapshot.accounts;
    const matches = accounts.filter((row) => row.key === account_key);
    const account = matches.length === 1 ? matches[0] : null;
    claude_relogin_target =
      account?.loginHeld &&
      accounts.filter((row) => row.number === account.number).length === 1
        ? account.key
        : null;
    renderProviders();
    const button = /** @type {HTMLButtonElement|null|undefined} */ (
      layer_element?.querySelector('button[data-claude-relogin-target]')
    );
    button?.focus();
  }

  /** @param {ProviderDescriptor} provider */
  function refreshAgyList(provider) {
    provider_requests.get(provider.key)?.abort();
    clearTimeout(provider_retries.get(provider.key));
    provider_retries.delete(provider.key);
    return refreshProvider(provider, refresh_generation, 0, true);
  }

  /**
   * @param {ProviderDescriptor} provider
   * @param {number} generation
   * @param {number} retry
   * @param {boolean} [fresh]
   */
  async function refreshProvider(provider, generation, retry, fresh = false) {
    const key = provider.key;
    const controller = new AbortController();
    provider_requests.set(key, controller);
    const timeout = setTimeout(() => controller.abort(), 12_000);
    /** @type {ProviderRead} */
    let read = { kind: 'error' };
    try {
      read = await Promise.race([
        (async () => {
          const response = await fetch(
            fresh ? `${provider.endpoint}?fresh=1` : provider.endpoint,
            {
              signal: controller.signal
            }
          );
          return response.ok
            ? readPayload(await response.json(), Date.now())
            : /** @type {const} */ ({ kind: 'error' });
        })(),
        new Promise((resolve) => {
          controller.signal.addEventListener(
            'abort',
            () => resolve({ kind: 'error' }),
            { once: true }
          );
        })
      ]);
    } catch {
      read = { kind: 'error' };
    } finally {
      clearTimeout(timeout);
    }
    if (
      destroyed ||
      generation !== refresh_generation ||
      provider_requests.get(key) !== controller
    ) {
      return null;
    }
    provider_requests.delete(key);
    provider_settled.add(key);
    provider_status.delete(key);
    if (read.kind === 'ok') {
      if (key === 'codex') {
        const previous = provider_snapshots.get(key);
        for (const account of read.snapshot.accounts) {
          if (account.plan || !account.lastPlan) {
            continue;
          }
          const prior = previous?.accounts.find(
            (row) => row.key === account.key
          )?.lastPlan;
          if (prior) {
            const delta =
              Date.parse(prior.observedAt) -
              Date.parse(account.lastPlan.observedAt);
            if (delta > 0) {
              account.lastPlan = prior;
            } else if (delta === 0 && prior.value !== account.lastPlan.value) {
              account.lastPlan = null;
            }
          }
        }
      }
      const active = read.snapshot.accounts.filter((account) => account.active);
      if (active.length === 1 && read.snapshot.active_state !== 'unknown') {
        const identity = JSON.stringify([active[0].key, active[0].email]);
        const previous = active_accounts.get(key);
        active_accounts.set(key, identity);
        if (previous && previous !== identity) {
          options.onAccountChange?.();
        }
      }
      provider_snapshots.set(key, read.snapshot);
    } else if (read.kind === 'empty') {
      provider_snapshots.delete(key);
    } else {
      const previous = provider_snapshots.get(key);
      if (previous !== undefined) {
        provider_snapshots.set(
          key,
          key === 'agy'
            ? {
                ...previous,
                held: true,
                active_state: 'unknown',
                accounts: previous.accounts
                  .filter(
                    (account) => !(account.active && account.alias === null)
                  )
                  .map((account) =>
                    account.active ? { ...account, active: false } : account
                  )
              }
            : { ...previous, held: true }
        );
      } else {
        provider_status.set(
          key,
          retry < 2 ? '조회 실패 · 재시도 중' : '조회 실패'
        );
      }
      if (!fresh && retry < 2 && pageShown()) {
        provider_retries.set(
          key,
          setTimeout(
            () => {
              provider_retries.delete(key);
              if (pageShown()) {
                void refreshProvider(provider, generation, retry + 1);
              } else {
                missed_poll = true;
              }
            },
            (retry + 1) * 5_000
          )
        );
      } else if (!fresh && retry < 2) {
        missed_poll = true;
      }
    }
    renderProviders();
    return read.kind === 'ok' ? read.snapshot : null;
  }

  async function refresh() {
    const generation = ++refresh_generation;
    cancelProviderWork();
    for (const provider of PROVIDERS) {
      if (!provider_settled.has(provider.key)) {
        provider_status.set(provider.key, '불러오는 중');
      }
    }
    renderProviders();
    await Promise.all(
      PROVIDERS.map((provider) => refreshProvider(provider, generation, 0))
    );
    if (!destroyed && generation === refresh_generation) {
      departure_refresh_pending = false;
      renderProviders();
    }
  }

  /**
   * A poll tick (UI-yu2o): read now while the page shows, else remember that a
   * poll came due so the page reads once when it shows again.
   */
  function onTick() {
    if (pageShown()) {
      void refresh();
    } else {
      missed_poll = true;
    }
  }

  /** The page shows again: run the poll that came due while it was hidden. */
  function onVisibilityChange() {
    if (!pageShown() && provider_retries.size > 0) {
      for (const timer of provider_retries.values()) {
        clearTimeout(timer);
      }
      provider_retries.clear();
      missed_poll = true;
    }
    if (pageShown() && missed_poll) {
      missed_poll = false;
      void refresh();
    }
  }

  /** Cancel the browser's managed attempt when the page closes. */
  function onPageHide() {
    const panel = login_panels.get('agy');
    if (
      !panel?.login_id ||
      !isPreparationPanel(panel) ||
      LOGIN_END_STATES.includes(panel.state)
    ) {
      return;
    }
    void cancelLogin(panel, true);
  }

  hide();
  if (options.limitPolicy) {
    bindLimitPolicy(options.limitPolicy);
  }
  onTick();
  interval_id = setInterval(onTick, POLL_MS);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  doc.defaultView?.addEventListener('pagehide', onPageHide);

  return {
    bindLimitPolicy,
    focusClaudeRelogin,
    /** Stop polling, release the document listeners and clear the mount. */
    destroy() {
      destroyed = true;
      cancelProviderWork();
      if (interval_id !== null) {
        clearInterval(interval_id);
        interval_id = null;
      }
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      doc.defaultView?.removeEventListener('pagehide', onPageHide);
      unsubscribe_limit_policy?.();
      unsubscribe_limit_policy = null;
      closeCard();
      hide();
      syncLoginPoll();
    }
  };
}
