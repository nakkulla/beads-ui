/**
 * The text of a failed request. A server refusal arrives as the reply's
 * `{ code, message }` object (`app/ws.js` rejects with `msg.error`), not an
 * `Error`, so `String(err)` reads `[object Object]`.
 */
import { PRESET_DIFF_LABELS } from '../views/settings-dialog/session-model.js';

const SPEED_REFUSAL = /^(quick_fix_)?([a-z_]+_speed)_unsupported$/;

/**
 * A speed refusal code (`<key>_speed_unsupported`, the quick_fix lane's with
 * its `quick_fix_` prefix) as the row it names; any other text unchanged.
 *
 * @param {string} text
 * @returns {string}
 */
export function refusalText(text) {
  const match = SPEED_REFUSAL.exec(text);
  const label = match ? PRESET_DIFF_LABELS[match[2]] : undefined;
  if (!match || label === undefined) {
    return text;
  }
  const lane = match[1] ? 'quick fix ' : '';
  return `${lane}${label} — 고른 모델이 fast를 지원하지 않습니다 (${text})`;
}

/**
 * An `Error`'s message, the refusal object's `message` (a strict validation
 * names its reason there), its `code`, or the value itself.
 *
 * @param {unknown} err
 * @returns {string}
 */
export function errorText(err) {
  if (err instanceof Error) {
    return refusalText(err.message);
  }
  const message = /** @type {any} */ (err)?.message;
  if (typeof message === 'string' && message.length > 0) {
    return refusalText(message);
  }
  const code = /** @type {any} */ (err)?.code;
  return typeof code === 'string' && code.length > 0 ? code : String(err);
}
