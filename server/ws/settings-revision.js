import { createHash } from 'node:crypto';
import { canonicalJson } from '../../app/data/keyed-patch.js';

/** @type {Map<string, Promise<void>>} */
const pending = new Map();

/**
 * Bind the editable projection to its workspace and layer. Unknown storage
 * keys stay on the server and are merged from a fresh read on every write.
 *
 * @param {string} root
 * @param {string} key
 * @param {{values: object, warnings: string[], state?: string}} layer
 */
export function settingsRevision(root, key, layer) {
  return createHash('sha256')
    .update(
      canonicalJson([
        root,
        key,
        layer.state === 'ready' ? null : layer.state,
        layer.values,
        layer.warnings
      ]) || ''
    )
    .digest('hex');
}

/**
 * A bd lane serializes commands. A compare, merge, write and readback span
 * several commands, so simultaneous panels must share the whole boundary.
 *
 * @param {string} root
 * @param {string} key
 * @param {() => Promise<void>} write
 */
export async function writeSettings(root, key, write) {
  const id = JSON.stringify([root, key]);
  const previous = pending.get(id);
  const current = previous ? previous.then(write, write) : write();
  pending.set(id, current);
  try {
    await current;
  } finally {
    if (pending.get(id) === current) {
      pending.delete(id);
    }
  }
}

/**
 * A disconnected writer can still be finishing. The recovery read must
 * observe that writer before reporting whether the requested values landed.
 *
 * @param {string} root
 * @param {string} key
 */
export function pendingSettingsWrite(root, key) {
  return pending.get(JSON.stringify([root, key]));
}
