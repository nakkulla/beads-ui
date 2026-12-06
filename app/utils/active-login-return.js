/**
 * The active-login departure record's shape and wording (UI-32oq §4.2, §4.4)
 * with pure formatters for server notices and account status screens.
 *
 * @typedef {Object} DepartureRecord
 * @property {string} [model]
 * @property {string} [default_slot]
 * @property {string} [default_saved_at]
 * @property {string} [to_slot]
 * @property {string} [to_saved_at]
 * @property {string[]} [windows]
 * @property {string} [departed_at]
 * @property {string[]} [depleted_windows]
 * @property {string} default_account - The default account the switch left.
 * @property {string} to_account - The account the active login moved to.
 * @property {string|null} until - ISO time after which the default may
 * return, or null when only its usage decides.
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isAccountKey(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !/\s/.test(value)
  );
}

/**
 * One departure record, or null when any field is outside the shape.
 *
 * @param {unknown} raw
 * @returns {DepartureRecord|null}
 */
export function parseDepartureRecord(raw) {
  if (
    !isRecord(raw) ||
    !isAccountKey(raw.default_account) ||
    !isAccountKey(raw.to_account) ||
    raw.default_account === raw.to_account
  ) {
    return null;
  }
  if (
    raw.until !== null &&
    !(typeof raw.until === 'string' && Number.isFinite(Date.parse(raw.until)))
  ) {
    return null;
  }
  return {
    default_account: raw.default_account,
    to_account: raw.to_account,
    until: raw.until
  };
}

/** @param {unknown} raw */
export function parseAgyDeparture(raw) {
  const base = parseDepartureRecord(raw);
  if (
    !base ||
    !isRecord(raw) ||
    !isAccountKey(raw.model) ||
    !isAccountKey(raw.default_slot) ||
    !isAccountKey(raw.to_slot) ||
    !isAccountKey(raw.default_saved_at) ||
    !isAccountKey(raw.to_saved_at) ||
    !Array.isArray(raw.windows) ||
    !raw.windows.length ||
    !raw.windows.every((key) => key === '5h' || key === '7d')
  ) {
    return null;
  }
  return {
    ...base,
    ...(typeof raw.departed_at === 'string' &&
    Number.isFinite(Date.parse(raw.departed_at))
      ? { departed_at: raw.departed_at }
      : {}),
    ...(Array.isArray(raw.depleted_windows) &&
    raw.depleted_windows.every((key) => key === '5h' || key === '7d')
      ? { depleted_windows: [...raw.depleted_windows] }
      : {}),
    model: raw.model,
    default_slot: raw.default_slot,
    default_saved_at: raw.default_saved_at,
    to_slot: raw.to_slot,
    to_saved_at: raw.to_saved_at,
    windows: [...raw.windows]
  };
}

/**
 * Local `HH:MM` of an ISO time — the return time a notice names.
 *
 * @param {string} iso
 * @returns {string}
 */
export function clockOf(iso) {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, '0')}:${String(
    date.getMinutes()
  ).padStart(2, '0')}`;
}

/**
 * When a standing record returns, without naming the default: `리셋 <HH:MM> 뒤
 * 복귀`, or `사용량 회복 확인 뒤 복귀` while `until` is null.
 *
 * @param {DepartureRecord} record
 * @returns {string}
 */
export function returnWhenOf(record) {
  return record.until === null
    ? '사용량 회복 확인 뒤 복귀'
    : `리셋 ${clockOf(record.until)} 뒤 복귀`;
}

/**
 * The return hint a departure notice and a status line carry while a record
 * stands. A notice names no default (its line already names both accounts);
 * a status line passes the default's display name.
 *
 * @param {DepartureRecord} record
 * @param {string} [default_name]
 * @returns {string}
 */
export function returnHintOf(record, default_name) {
  const who =
    typeof default_name === 'string' && default_name.length > 0
      ? `default ${default_name}`
      : 'default';
  return `${who} ${returnWhenOf(record)}`;
}

/**
 * @param {{auto_switch: boolean, default_account: string|null}|null} entry
 * @param {DepartureRecord|null|undefined} departure - Undefined if unreadable.
 * @param {string|null} active_key
 * @param {string} default_name
 * @returns {{kind: 'hidden'|'default'}|{kind: 'automatic'|'unknown-route', text: string}}
 */
export function activeLoginReturnStatus(
  entry,
  departure,
  active_key,
  default_name
) {
  if (entry?.auto_switch !== true || !entry.default_account || !active_key) {
    return { kind: 'hidden' };
  }
  if (active_key === entry.default_account) {
    return { kind: 'default' };
  }
  if (departure === null) {
    return {
      kind: 'unknown-route',
      text: '전환 경로 알 수 없음 · 기본 계정 복귀 예정 없음'
    };
  }
  if (
    departure === undefined ||
    departure.default_account !== entry.default_account ||
    departure.to_account !== active_key
  ) {
    return { kind: 'hidden' };
  }
  const time =
    departure.until === null ? '' : `${clockOf(departure.until)} 이후 `;
  return {
    kind: 'automatic',
    text: `자동 전환 · ${time}기본 계정 ${default_name}의 사용량 회복을 확인하면 복귀`
  };
}
