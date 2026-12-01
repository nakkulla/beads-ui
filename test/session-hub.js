import { shellQuote } from '../server/worker/tmux-launcher.js';

/**
 * Encode one session-hub CLI response.
 *
 * @param {Record<string, unknown>} value
 * @param {number} [code]
 */
export function hubReply(value, code = 0) {
  return {
    code,
    stdout: JSON.stringify({ ok: code === 0, ...value }),
    stderr: ''
  };
}

/**
 * The old hub field names and the names a retired-tmux hub answers with
 * (`pane` → `pane_id`, `tmux_session` → `workspace`, `window` → `tab`).
 * beads-ui reads both; tests pin each shape.
 */
const HUB_RENAMES = /** @type {const} */ ([
  ['pane', 'pane_id'],
  ['tmux_session', 'workspace'],
  ['window', 'tab']
]);

/**
 * One hub answer or row as a renamed hub writes it: every old location
 * field moves to its new name and the old name is gone.
 *
 * @param {Record<string, unknown>} value - An answer in the old names.
 * @returns {Record<string, unknown>}
 */
export function renamedHubFields(value) {
  /** @type {Record<string, unknown>} */
  const renamed = { ...value };
  for (const [old_name, new_name] of HUB_RENAMES) {
    if (old_name in renamed) {
      renamed[new_name] = renamed[old_name];
      delete renamed[old_name];
    }
  }
  return renamed;
}

/**
 * Render only the runner argv for existing conversation prompt assertions.
 * The actual hub call stays an argument array; no shell executes this text.
 *
 * @param {string[][]} calls
 */
export function hubCommand(calls) {
  const opened = calls.find((call) => call[0] === 'open');
  return opened
    ? `exec ${opened
        .slice(opened.indexOf('--') + 1)
        .map(shellQuote)
        .join(' ')}`
    : '';
}
